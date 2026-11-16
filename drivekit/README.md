# DriveKit

A privacy-first disk toolkit for Windows, built with Electron and TypeScript: data recovery, file repair, backup, partitions, cloning, rescue media, PC transfer and NAS/RAID recovery in one app.

The design follows lessons from an audit of a commercial recovery suite. That suite sent telemetry in plain HTTP, left kernel drivers running, ran its whole UI as administrator and loaded DLLs from user-writable folders. DriveKit does none of that:

- **No telemetry.** The app window cannot make network requests at all. The only network use is PC Transfer, on your local network, while you have it open.
- **No drivers.** Disks are read and written through standard Windows interfaces and Windows' own tools.
- **Least privilege.** The app runs as you. Administrator rights are requested through a normal UAC prompt only for the step that needs them: a read-only scan helper, a disk writer for cloning, or Windows' partition tools.
- **Nothing changes without a preview.** Every operation that writes to a disk shows the exact steps first and asks you to type the disk number to confirm. The Windows disk is protected from destructive operations.
- **Originals are never modified.** Recovery and repair always write new files, never onto the drive being recovered.

## Modules

| Module | What it does |
|---|---|
| **Data Recovery** | Quick Scan finds deleted files with names and folders on FAT12/16/32 and exFAT. Deep Scan finds ~60 file types by content on any drive. Results come with previews, filters and a condition rating. |
| **File Repair** | Repairs JPEG (cut-off files, and broken headers using a reference photo), PNG, ZIP-based documents (DOCX, XLSX, PPTX, ODT, EPUB), PDF (rebuilds the cross-reference table) and MP4/MOV box structure. |
| **Backup & Restore** | Full, incremental and differential backups of folders (file level) or of a whole disk or partition (block-level image, changed blocks only, Windows volumes read from a shadow copy), with versions, gzip compression, optional AES-256 encryption, retention, verification, and schedules through Windows Task Scheduler. Image runs restore to an .img file or, through Clone & Migrate, to a disk. |
| **Partition Manager** | Disk map, then create, delete, format, resize, split, merge, move, change letter or label, MBR↔GPT, FAT32→NTFS. Changes are queued, previewed and applied by Windows' own tools, except moving, which DriveKit does itself with a resumable journal. |
| **Clone & Migrate** | Disk and partition cloning (every sector, or used areas only), disk images with checksums, restore, Windows migration to an SSD from a snapshot, GPT fix-up for larger disks, verification. |
| **Bootable Media** | Builds a Windows PE rescue ISO or USB with a command-line recovery tool. Needs the free Windows ADK and WinPE add-on; the app checks for them and explains what to install. |
| **PC Transfer** | Sends folders, browser bookmark files and an installed-apps list from an old PC to a new one over the local network, encrypted, paired with a one-time code. |
| **NAS & RAID** | Rebuilds RAID 0, 1, 5 (one missing drive allowed) and JBOD from drive images, auto-detects the layout, and browses and recovers files from ext2/3/4 volumes. |

## Known limits

- NTFS Quick Scan is not supported. NTFS drives are covered by Deep Scan, without original names.
- Partition, clone and boot-media operations were tested on disk images and generated scripts, not on real disks. Try them on a spare disk first.
- File Repair was tested on generated damaged files, not on real camera or Office files.
- PC Transfer was tested over loopback on one PC, not between two real PCs.
- RAID 6/10, LVM (Synology SHR) and Btrfs are detected but not assembled or browsed.
- Moving partitions only works on data disks: not on the disk Windows runs from, BitLocker volumes, dynamic disks or Storage Spaces. A move that is interrupted can be resumed, but a backup is still needed: see the guarantees in `src/engine/partitions-ops/move.ts`.
- Partition, clone and boot-USB operations refuse disks that don't report a Windows unique ID, because DriveKit can't otherwise be sure it's writing to the disk you confirmed.
- Encrypted backup sets made by builds before the security review can't be opened. Create a new set.
- The installer is not code-signed, so Windows SmartScreen warns on first run.

## Develop

```
pnpm install
pnpm dev          # run the app
pnpm test         # unit and integration tests
pnpm typecheck
pnpm smoke        # build, then run the real app end to end against a test image
pnpm dist         # build the Windows installer into release/
```

If `pnpm install` skips Electron's download, run `node install.js` inside `node_modules/.pnpm/electron@*/node_modules/electron`.
