// LAN addresses for the receiver to show. Only private IPv4 ranges: DriveKit transfers are meant
// for computers on the same home or office network, never across the internet.

import { networkInterfaces } from 'node:os'

export function isPrivateIPv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

export function lanAddresses(): string[] {
  const out: string[] = []
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && isPrivateIPv4(a.address) && !out.includes(a.address)) out.push(a.address)
    }
  }
  return out
}

/** Parses "192.168.1.20:48620" or "192.168.1.20" (default port). Only private IPv4 or loopback is accepted. */
export function parseAddress(raw: string, defaultPort: number): { host: string; port: number } {
  const m = /^\s*(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?\s*$/.exec(raw)
  if (!m) throw new Error('Enter the address shown on the new PC, like 192.168.1.20:48620')
  const host = m[1]!
  const port = m[2] ? Number(m[2]) : defaultPort
  if (host.split('.').some((p) => Number(p) > 255)) throw new Error(`${host} is not a valid IPv4 address`)
  if (!isPrivateIPv4(host) && !host.startsWith('127.')) throw new Error(`${host} is not a local network address. DriveKit only transfers between PCs on the same network.`)
  if (port < 1 || port > 65535) throw new Error(`Port ${port} is out of range`)
  return { host, port }
}
