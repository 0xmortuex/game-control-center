// The module list. Only Data Recovery is built; the rest say so plainly.

import { el } from './util'

export interface ModuleDef {
  id: string
  title: string
  icon: string
  phase: number | null
  summary: string
  planned?: string[]
}

export const MODULES: ModuleDef[] = [
  { id: 'recovery', title: 'Data Recovery', icon: '⟲', phase: null, summary: 'Find and restore deleted files.' },
  {
    id: 'repair',
    title: 'File Repair',
    icon: '✚',
    phase: null,
    summary: 'Repair corrupted photos, videos and documents.',
    planned: ['JPEG: rebuild broken headers and cut-off images', 'PNG: fix chunk checksums', 'MP4/MOV: rebuild the index from a healthy reference video', 'Word, Excel, PowerPoint (DOCX/XLSX/PPTX): rebuild the ZIP directory']
  },
  {
    id: 'backup',
    title: 'Backup & Restore',
    icon: '⛁',
    phase: null,
    summary: 'Scheduled full, incremental and differential backups.',
    planned: ['File and folder backups with versioning', 'Full, incremental and differential modes', 'Schedules through Windows Task Scheduler', 'Restore any version, verify archives']
  },
  {
    id: 'partitions',
    title: 'Partition Manager',
    icon: '▦',
    phase: null,
    summary: 'Create, resize, split, merge, format and convert partitions.',
    planned: ['Visual disk map', 'Create, delete, resize, move, merge, split', 'MBR to GPT conversion, FAT32 to NTFS conversion', 'Every change is previewed first and tested on virtual disks before release']
  },
  {
    id: 'clone',
    title: 'Clone & Migrate',
    icon: '⧉',
    phase: null,
    summary: 'Copy a disk or move Windows from HDD to SSD.',
    planned: ['Sector and used-space disk cloning', 'Windows migration to a new SSD', 'Partition alignment for SSDs']
  },
  {
    id: 'bootable',
    title: 'Bootable Media',
    icon: '⏻',
    phase: null,
    summary: 'Make a rescue USB that runs DriveKit outside Windows.',
    planned: ['Build a WinPE rescue USB (needs the free Windows ADK)', 'Recovery and backup restore from the USB']
  },
  {
    id: 'transfer',
    title: 'PC Transfer',
    icon: '⇄',
    phase: null,
    summary: 'Move files and settings to a new PC.',
    planned: ['Encrypted PC-to-PC transfer over your local network', 'User folders, browser bookmarks, selected settings', 'Installed apps: list and reinstall guidance (apps cannot be copied reliably)']
  },
  {
    id: 'raid',
    title: 'NAS & RAID',
    icon: '☷',
    phase: null,
    summary: 'Recover data from NAS drives and RAID arrays.',
    planned: ['Rebuild RAID 0, 1, 5, 6 and 10 from disk images, with LVM volumes', 'Read Linux file systems used by NAS boxes (ext4, Btrfs)']
  }
]

export function renderPlanned(m: ModuleDef): HTMLElement {
  return el(
    'section',
    { class: 'planned' },
    el('div', { class: 'eyebrow', text: m.phase ? `Not built yet · planned for phase ${m.phase}` : 'Module' }),
    el('h1', { text: m.title }),
    el('p', { class: 'lead', text: m.summary }),
    el('ul', { class: 'plan-list' }, ...(m.planned ?? []).map((p) => el('li', { text: p })))
  )
}
