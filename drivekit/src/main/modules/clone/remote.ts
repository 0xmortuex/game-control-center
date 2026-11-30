// Reads a raw disk through DriveKit's existing read-only scan helper, so "disk → image file" jobs
// need no writer: the elevated helper only reads, and the app (running as the user) writes the file.

import type { BlockDevice } from '../../../engine/device'
import { checkRange } from '../../../engine/device'
import type { HelperClient } from '../../../shared/client'
import { MAX_READ } from '../../../helper/core'

export class RemoteDevice implements BlockDevice {
  readonly path: string
  readonly size: number
  private client: HelperClient
  private id: number
  private ownsClient: boolean

  constructor(client: HelperClient, deviceId: number, path: string, size: number, ownsClient: boolean) {
    this.client = client
    this.id = deviceId
    this.path = path
    this.size = size
    this.ownsClient = ownsClient
  }

  async read(offset: number, length: number): Promise<Buffer> {
    checkRange(offset, length)
    const end = Math.min(offset + length, this.size)
    const parts: Buffer[] = []
    for (let pos = offset; pos < end; pos += MAX_READ) {
      const len = Math.min(MAX_READ, end - pos)
      const { bin } = await this.client.request('read', { deviceId: this.id, extents: [{ offset: 0, length: this.size }], offset: pos, length: len })
      const b = bin ?? Buffer.alloc(0)
      parts.push(b)
      if (b.length < len) break
    }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts)
  }

  async close(): Promise<void> {
    try {
      await this.client.request('close', { deviceId: this.id })
    } finally {
      if (this.ownsClient) this.client.close()
    }
  }
}

export async function openRemoteDisk(client: HelperClient, path: string, size: number, sectorSize: number, ownsClient: boolean): Promise<RemoteDevice> {
  const { result } = await client.request<{ deviceId: number; size: number }>('open', { path, size, sectorSize })
  if (result.size !== size) throw new Error(`The helper opened ${path} with size ${result.size}, expected ${size}`)
  return new RemoteDevice(client, result.deviceId, path, size, ownsClient)
}
