# DriveKit

A privacy-first disk toolkit for Windows, built with Electron and TypeScript.

The design follows lessons from an audit of a commercial recovery suite. That suite sent telemetry in plain HTTP, left kernel drivers running, ran its whole UI as administrator and loaded DLLs from user-writable folders. DriveKit does none of that:

- **No network.** Every network request is blocked inside the app. There is no telemetry, update check or analytics.
- **No drivers.** Disks are read through the standard Windows raw-device interface.
- **Least privilege.** The app runs as you. Only a small scan helper is started as administrator, after a normal UAC prompt, and only to read a physical disk. The helper has no way to write anything. Recovered files are written by the non-admin app.
- **Read-only scanning.** The engine opens every source read-only.
- **Safe saving.** Recovered files can't be saved onto the drive being recovered. Names from the disk are sanitised, so a crafted file name can't escape the output folder.

## Status

| Module | Status |
|---|---|
| Data Recovery | **Working (phase 1)** |
| File Repair | Planned, phase 2 |
| Backup & Restore | Planned, phase 3 |
| Partition Manager, Clone & Migrate | Planned, phase 4 |
| Bootable Media, PC Transfer, NAS & RAID | Planned, phase 5 |

### Data Recovery (phase 1)

- **Quick Scan** finds deleted files with their original names and folders on FAT12, FAT16, FAT32 and exFAT. That covers most USB sticks, SD cards and camera cards. NTFS Quick Scan is **not supported yet**. NTFS drives are covered by Deep Scan, but without original names.
- **Deep Scan** finds files by their content on any drive. It recognises about 60 file types, including photos, video, audio, Office documents, PDF, archives, executables, SQLite and Outlook PST. Most types get an exact length from their internal structure.
- **Results** come with filters by type, state, size and name, plus previews of images, video, audio and text, and a hex view for everything else.
- **Condition labels** tell you whether a deleted file's space has been reused since deletion.
- **Disk images** (`.img`, `.dd`) can be scanned without administrator rights.

## Develop

```
pnpm install
pnpm dev          # run the app
pnpm test         # unit + integration tests
pnpm typecheck
pnpm smoke        # build, then launch the real app against a test image
```

If `pnpm install` skips Electron's download, run `node install.js` inside `node_modules/.pnpm/electron@*/node_modules/electron`.
