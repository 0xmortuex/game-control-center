// Types shared by the engine, the helper process, the Electron main process and the UI.

export type Category =
  | 'image'
  | 'video'
  | 'audio'
  | 'document'
  | 'archive'
  | 'database'
  | 'executable'
  | 'email'
  | 'other'

export const CATEGORIES: Category[] = ['image', 'video', 'audio', 'document', 'archive', 'database', 'executable', 'email', 'other']

export type FileStatus = 'deleted' | 'existing' | 'carved'

/** good = data area not reused; overwritten = some clusters now belong to other files; partial = data incomplete or unreadable; unknown = can't tell. */
export type Quality = 'good' | 'overwritten' | 'partial' | 'unknown'

/** A run of bytes on the source device. offset -1 means a sparse run (reads as zeros). */
export interface Extent {
  offset: number
  length: number
}

/** A file found by a scan, before the main process assigns it an id. */
export interface FileEntry {
  origin: 'ntfs' | 'fat' | 'exfat' | 'ext' | 'hfsplus' | 'carved'
  status: FileStatus
  name: string
  /** Folder path inside the volume, '/'-separated, '' for the root. */
  dir: string
  ext: string
  category: Category
  size: number
  /** Last-modified time, ms since epoch. */
  mtime?: number
  quality: Quality
  /** Byte runs on the scanned device. Offsets are absolute device offsets once they leave the helper. */
  extents: Extent[]
  /** Small files stored inside the file record itself (NTFS resident data), base64. */
  inline?: string
  note?: string
}

export interface FoundFile extends FileEntry {
  id: number
  /** Partition label the file came from, when a whole disk was scanned. */
  volume?: string
}

export type FsKind = 'ntfs' | 'fat12' | 'fat16' | 'fat32' | 'exfat' | 'hfsplus'

export interface PartitionInfo {
  index: number
  scheme: 'mbr' | 'gpt' | 'none'
  offset: number
  size: number
  /** MBR type byte as hex, or GPT type GUID. */
  type: string
  name?: string
  fs: FsKind | null
}

/** A file system found by its boot sector where no partition table entry points. */
export interface LostVolume {
  /** Byte offset of the volume on the device. */
  offset: number
  size: number
  kind: FsKind
  label?: string
  /** Offset inside the volume of the boot sector copy to read instead, when the primary boot sector is gone. */
  bootCopy?: number
  /** Structures that failed their checks. When set, Quick Scan cannot trust this volume. */
  damaged?: string[]
  /** Paths of folders whose entries failed their checks. Quick Scan leaves out everything in and below them. */
  damagedFolders?: string[]
}

export interface DeviceLayout {
  scheme: 'mbr' | 'gpt' | 'none'
  partitions: PartitionInfo[]
}

const EXT_CATEGORY: Record<string, Category> = {}
function add(c: Category, exts: string): void {
  for (const e of exts.split(' ')) EXT_CATEGORY[e] = c
}
add('image', 'jpg jpeg png gif bmp webp tif tiff cr2 cr3 nef arw dng heic heif avif psd psb ico svg raw orf rw2 raf')
add('video', 'mp4 m4v mov avi mkv webm wmv flv f4v mpg mpeg 3gp 3g2 ogv mts m2ts ts')
add('audio', 'mp3 wav w64 ogg oga opus flac m4a aac wma mid midi aif aiff amr')
add('document', 'pdf doc docx xls xlsx ppt pptx odt ods odp odg rtf txt csv epub vsdx md html htm xml json')
add('archive', 'zip 7z rar gz tgz bz2 xz zst tar cab iso jar apk ipa vhd vhdx vmdk qcow2')
add('database', 'sqlite db mdb accdb')
add('executable', 'exe dll sys msi elf so o macho dylib')
add('email', 'pst ost msg eml')

export function categoryOf(ext: string): Category {
  return EXT_CATEGORY[ext.toLowerCase()] ?? 'other'
}

export function extOf(name: string): string {
  const i = name.lastIndexOf('.')
  return i > 0 && i < name.length - 1 ? name.slice(i + 1).toLowerCase() : ''
}
