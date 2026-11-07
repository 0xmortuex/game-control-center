import type { DeviceLayout, FoundFile, PartitionInfo } from '../shared/types'

export type { DeviceLayout, FoundFile, PartitionInfo }

export interface WinPartition {
  number: number
  offset: number
  size: number
  letter: string | null
  label: string | null
  fileSystem: string | null
  type: string | null
}

export interface WinDisk {
  number: number
  name: string
  size: number
  busType: string
  partitionStyle: string
  sectorSize: number
  isSystem: boolean
  isBoot: boolean
  partitions: WinPartition[]
}

export interface SourceInfo {
  id: number
  kind: 'disk' | 'image'
  label: string
  size: number
  layout: DeviceLayout
  letters: string[]
  partitionLabels: Record<number, string>
}

export interface ResultFilter {
  text?: string
  categories?: string[]
  statuses?: string[]
  minSize?: number
  sort?: { key: 'name' | 'size' | 'mtime' | 'dir' | 'ext'; dir: 'asc' | 'desc' }
}

export interface ResultPage {
  total: number
  rows: FoundFile[]
  facets: { category: Record<string, number>; status: Record<string, number> }
  running: boolean
}

export interface ScanProgress {
  scanId: number
  stage: string
  stageIndex: number
  stageCount: number
  done: number
  total: number
  found: number
}

export interface ScanDone {
  scanId: number
  cancelled: boolean
  errors: string[]
  notes: string[]
}

export interface RecoverResult {
  recovered: number
  bytes: number
  failed: { name: string; error: string }[]
  folder: string
}

interface Bridge {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>
  on(event: string, cb: (data: unknown) => void): () => void
}

declare global {
  interface Window {
    drivekit: Bridge
  }
}

const b = () => window.drivekit

export const api = {
  info: () => b().invoke('app:info') as Promise<{ elevated: boolean; version: string }>,
  disks: () => b().invoke('disks:list') as Promise<WinDisk[]>,
  openImage: () => b().invoke('source:open-image') as Promise<SourceInfo | null>,
  openDisk: (n: number) => b().invoke('source:open-disk', n) as Promise<SourceInfo>,
  startScan: (req: { sourceId: number; offset: number; size: number; quick: boolean; deep: boolean; includeExisting: boolean }) =>
    b().invoke('scan:start', req) as Promise<number>,
  cancelScan: (id: number) => b().invoke('scan:cancel', id) as Promise<void>,
  query: (id: number, filter: ResultFilter, offset: number, limit: number) => b().invoke('scan:query', id, filter, offset, limit) as Promise<ResultPage>,
  preview: (scanId: number, fileId: number) =>
    b().invoke('file:preview', scanId, fileId) as Promise<{ file: FoundFile; data: Uint8Array; truncated: boolean }>,
  pickFolder: () => b().invoke('recover:pick-folder') as Promise<string | null>,
  recover: (scanId: number, pick: { ids?: number[]; filter?: ResultFilter }, dir: string) =>
    b().invoke('recover:start', scanId, pick, dir) as Promise<RecoverResult>,
  openFolder: (dir: string) => b().invoke('shell:open-folder', dir) as Promise<void>,
  on: <T>(event: 'scan-progress' | 'scan-done' | 'recover-progress', cb: (d: T) => void) => b().on(event, cb as (d: unknown) => void)
}

/** Generic access for feature modules: channels "<id>:..." and events "<id>-...". */
export function invoke<T = unknown>(channel: string, ...args: unknown[]): Promise<T> {
  return b().invoke(channel, ...args) as Promise<T>
}

export function onEvent<T = unknown>(event: string, cb: (data: T) => void): () => void {
  return b().on(event, cb as (d: unknown) => void)
}
