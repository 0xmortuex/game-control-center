// Fixture disk layout for planner tests (no real disks involved).

import { GUID_BASIC, GUID_ESP, GUID_MSR, GUID_RECOVERY, GiB, MiB, type DiskState, type LayoutState, type PartState } from '../../src/engine/partitions-ops'

function part(p: Partial<PartState> & Pick<PartState, 'number' | 'offset' | 'size'>): PartState {
  return {
    letter: null,
    label: null,
    fileSystem: null,
    type: 'Basic',
    gptType: GUID_BASIC,
    mbrType: null,
    isSystem: false,
    isBoot: false,
    isActive: false,
    usedBytes: null,
    sizeMin: null,
    sizeMax: null,
    ...p
  }
}

function disk(d: Partial<DiskState> & Pick<DiskState, 'number' | 'size' | 'partitions'>): DiskState {
  return { name: `Disk ${d.number}`, partitionStyle: 'GPT', sectorSize: 512, isSystem: false, isBoot: false, isOffline: false, isReadOnly: false, ...d }
}

export function fixture(): LayoutState {
  return {
    systemLetter: 'C',
    reservedLetters: ['Z'],
    disks: [
      // Windows disk: ESP, MSR, C:, recovery, then 50 GB free.
      disk({
        number: 0,
        size: 500 * GiB,
        isSystem: true,
        isBoot: true,
        partitions: [
          part({ number: 1, offset: 1 * MiB, size: 100 * MiB, type: 'System', gptType: GUID_ESP, fileSystem: 'FAT32', isSystem: true }),
          part({ number: 2, offset: 101 * MiB, size: 16 * MiB, type: 'Reserved', gptType: GUID_MSR }),
          part({ number: 3, offset: 117 * MiB, size: 400 * GiB, letter: 'C', fileSystem: 'NTFS', isBoot: true, usedBytes: 120 * GiB, sizeMin: 130 * GiB, sizeMax: 400 * GiB }),
          part({ number: 4, offset: 117 * MiB + 400 * GiB, size: 800 * MiB, type: 'Recovery', gptType: GUID_RECOVERY, fileSystem: 'NTFS' })
        ]
      }),
      // Data disk: D: 200 GB, E: 100 GB, 200 GB free, F: exFAT 100 GB, then free to the end.
      disk({
        number: 1,
        size: 1000 * GiB,
        partitions: [
          part({ number: 1, offset: 1 * MiB, size: 200 * GiB, letter: 'D', label: 'Data', fileSystem: 'NTFS', usedBytes: 50 * GiB, sizeMin: 60 * GiB, sizeMax: 200 * GiB }),
          part({ number: 2, offset: 1 * MiB + 200 * GiB, size: 100 * GiB, letter: 'E', label: 'Media', fileSystem: 'NTFS', usedBytes: 10 * GiB, sizeMin: 12 * GiB, sizeMax: 300 * GiB }),
          part({ number: 3, offset: 1 * MiB + 500 * GiB, size: 100 * GiB, letter: 'F', label: 'Swap', fileSystem: 'exFAT', usedBytes: 1 * GiB })
        ]
      }),
      // USB stick, MBR, one FAT32 partition.
      disk({
        number: 2,
        size: 64 * GiB,
        partitionStyle: 'MBR',
        partitions: [part({ number: 1, offset: 1 * MiB, size: 16 * GiB, letter: 'G', label: 'USB', fileSystem: 'FAT32', type: 'FAT32', gptType: null, mbrType: 0x0c, usedBytes: 2 * GiB })]
      }),
      // Empty GPT disk.
      disk({ number: 3, size: 100 * GiB, partitions: [] }),
      // Uninitialized disk.
      disk({ number: 4, size: 50 * GiB, partitionStyle: 'RAW', partitions: [] }),
      // Offline data disk.
      disk({ number: 5, size: 100 * GiB, isOffline: true, partitions: [part({ number: 1, offset: 1 * MiB, size: 50 * GiB, fileSystem: 'NTFS' })] })
    ]
  }
}
