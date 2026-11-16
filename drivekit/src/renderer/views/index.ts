import { createView as backup } from './backup'
import { createView as bootable } from './bootable'
import { createView as clone } from './clone'
import { createView as partitions } from './partitions'
import { createView as raid } from './raid'
import { createView as repair } from './repair'
import { createView as transfer } from './transfer'

export const VIEWS: Record<string, () => HTMLElement> = { repair, backup, partitions, clone, bootable, transfer, raid }
