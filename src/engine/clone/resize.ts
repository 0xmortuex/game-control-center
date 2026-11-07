// Builds the PowerShell command that grows a partition into free space after cloning to a bigger
// disk. DriveKit does not run it itself: Windows' own Resize-Partition grows NTFS safely, and the
// user (or the integrator's UI) runs it once the cloned disk is online.

export type ResizeTarget = { diskNumber: number; partitionNumber: number } | { driveLetter: string }

function int(v: number, name: string): number {
  if (!Number.isSafeInteger(v) || v < 0 || v > 9999) throw new Error(`${name} must be a small non-negative integer`)
  return v
}

export function resizePartitionCommand(t: ResizeTarget): string {
  if ('driveLetter' in t) {
    if (!/^[A-Za-z]$/.test(t.driveLetter)) throw new Error('Drive letter must be a single letter')
    const l = t.driveLetter.toUpperCase()
    return `Resize-Partition -DriveLetter ${l} -Size (Get-PartitionSupportedSize -DriveLetter ${l}).SizeMax`
  }
  const d = int(t.diskNumber, 'Disk number')
  const p = int(t.partitionNumber, 'Partition number')
  return `Resize-Partition -DiskNumber ${d} -PartitionNumber ${p} -Size (Get-PartitionSupportedSize -DiskNumber ${d} -PartitionNumber ${p}).SizeMax`
}
