import { EventEmitter } from 'node:events'
import net from 'node:net'
import { describe, expect, it } from 'vitest'
import { icmpProbe, parseEchoReply, PingParseError, tcpProbe } from '../src/main/netq/probes'

describe('parseEchoReply', () => {
  const reply = (line: string): string =>
    `\r\nPinging x with 32 bytes of data:\r\n${line}\r\n\r\nPing statistics for x:\r\n    Packets: Sent = 1, Received = 1, Lost = 0 (0% loss),\r\n`

  it('reads English', () => {
    expect(parseEchoReply(reply('Reply from 1.1.1.1: bytes=32 time=4ms TTL=56'))).toEqual({ kind: 'reply', ms: 4 })
  })
  it('reads "<1ms" as 1 (ping.exe prints whole milliseconds)', () => {
    expect(parseEchoReply(reply('Reply from 127.0.0.1: bytes=32 time<1ms TTL=128'))).toEqual({ kind: 'reply', ms: 1 })
  })
  it('reads French with a space before ms', () => {
    expect(parseEchoReply(reply('Réponse de 1.1.1.1 : octets=32 temps=12 ms TTL=57'))).toEqual({ kind: 'reply', ms: 12 })
  })
  it('reads Russian (the unit is "мс")', () => {
    expect(parseEchoReply(reply('Ответ от 1.1.1.1: число байт=32 время=7мс TTL=57'))).toEqual({ kind: 'reply', ms: 7 })
  })
  it('reads Turkish, German and Chinese', () => {
    expect(parseEchoReply(reply('1.1.1.1 yanıtı: bayt=32 süre=12ms TTL=57')).kind).toBe('reply')
    expect(parseEchoReply(reply('Antwort von 1.1.1.1: Bytes=32 Zeit=9ms TTL=57')).kind).toBe('reply')
    expect(parseEchoReply(reply('来自 1.1.1.1 的回复: 字节=32 时间=15ms TTL=57')).kind).toBe('reply')
  })
  it('reads a timeout in English and Turkish as lost', () => {
    const en =
      'Pinging 10.0.0.9 with 32 bytes of data:\r\nRequest timed out.\r\n\r\nPing statistics for 10.0.0.9:\r\n    Packets: Sent = 1, Received = 0, Lost = 1 (100% loss),\r\n'
    const tr =
      '10.0.0.9 için Ping işlemi:\r\nİstek zaman aşımına uğradı.\r\n\r\nPing istatistikleri:\r\n    Paket: Gönderilen = 1, Alınan = 0, Kaybolan = 1 (%100 kayıp),\r\n'
    expect(parseEchoReply(en)).toEqual({ kind: 'lost' })
    expect(parseEchoReply(tr)).toEqual({ kind: 'lost' })
  })
  it('treats an unreachable message from a router as lost, not as a reply', () => {
    const out =
      'Pinging 10.0.0.9:\r\nReply from 192.168.1.1: Destination host unreachable.\r\n\r\nPing statistics for 10.0.0.9:\r\n    Packets: Sent = 1, Received = 1, Lost = 0 (0% loss),\r\n'
    expect(parseEchoReply(out)).toEqual({ kind: 'lost' })
  })
  it('raises when the host name was not found (no summary at all)', () => {
    expect(() => parseEchoReply('Ping request could not find host nope.invalid. Please check the name and try again.')).toThrow(PingParseError)
  })
  it('raises on a reply line whose time cannot be read, instead of guessing', () => {
    expect(() => parseEchoReply('Reply from 1.1.1.1: bytes=32 time=?? TTL=56')).toThrow(/time could not be read/)
  })
  it('raises on empty output', () => {
    expect(() => parseEchoReply('')).toThrow(PingParseError)
    expect(() => parseEchoReply('   \r\n')).toThrow(/not recognised/)
  })
})

describe('icmpProbe', () => {
  it('refuses a host that could be a ping option or a shell trick before running anything', async () => {
    await expect(icmpProbe('-t')).rejects.toThrow()
    await expect(icmpProbe('1.1.1.1 & calc')).rejects.toThrow()
  })
  it.skipIf(process.platform !== 'win32')('measures a real echo to loopback with ping.exe', async () => {
    const ms = await icmpProbe('127.0.0.1')
    expect(ms).not.toBeNull()
    expect(ms as number).toBeGreaterThanOrEqual(0)
    expect(ms as number).toBeLessThan(500)
  })
})

type FakeSocket = EventEmitter & { destroy: () => void; destroyed: number }
function fakeSocket(): FakeSocket {
  const s = new EventEmitter() as FakeSocket
  s.destroyed = 0
  s.destroy = () => {
    s.destroyed++
  }
  return s
}

describe('tcpProbe', () => {
  it('measures the connect time to a loopback server', async () => {
    const server = net.createServer((sock) => sock.destroy())
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as net.AddressInfo).port
    try {
      const ms = await tcpProbe('127.0.0.1', port, 1000)
      expect(ms).not.toBeNull()
      expect(ms as number).toBeGreaterThanOrEqual(0)
      expect(ms as number).toBeLessThan(500)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('raises, with a plain message, when nothing listens on the port', async () => {
    const server = net.createServer()
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as net.AddressInfo).port
    await new Promise<void>((r) => server.close(() => r()))
    await expect(tcpProbe('127.0.0.1', port, 3000)).rejects.toThrow(/nothing is listening/)
  })

  it('reports a probe with no answer as lost, destroys the socket and clears its timer', async () => {
    const socket = fakeSocket()
    let fire: (() => void) | null = null
    const cleared: unknown[] = []
    const p = tcpProbe('127.0.0.1', 9, 1000, {
      connect: () => socket as unknown as net.Socket,
      setTimer: (fn) => {
        fire = fn
        return 'timer-1'
      },
      clearTimer: (h) => cleared.push(h)
    })
    await Promise.resolve()
    expect(fire).not.toBeNull()
    ;(fire as unknown as () => void)()
    await expect(p).resolves.toBeNull()
    expect(socket.destroyed).toBe(1)
    expect(cleared).toEqual(['timer-1'])
  })

  it('treats "host unreachable" as lost and any other socket error as an error', async () => {
    const start = (): { socket: FakeSocket; probe: Promise<number | null> } => {
      const socket = fakeSocket()
      const probe = tcpProbe('127.0.0.1', 9, 1000, {
        connect: () => socket as unknown as net.Socket,
        setTimer: () => 't',
        clearTimer: () => undefined
      })
      return { socket, probe }
    }
    const a = start()
    await Promise.resolve()
    a.socket.emit('error', Object.assign(new Error('unreachable'), { code: 'EHOSTUNREACH' }))
    await expect(a.probe).resolves.toBeNull()

    const b = start()
    await Promise.resolve()
    b.socket.emit('error', Object.assign(new Error('denied'), { code: 'EACCES' }))
    await expect(b.probe).rejects.toThrow(/TCP probe/)
  })

  it('refuses a host that is not a host name', async () => {
    await expect(tcpProbe('a b', 80)).rejects.toThrow()
  })
})
