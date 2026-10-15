/**
 * The real, read-only readers behind the Wi-Fi shield: two netsh queries and one powercfg query.
 * None of them changes anything or needs administrator rights.
 */
import type { WifiPowerSaving } from '../../shared/wifi'
import { parsePowerQuery } from '../boost2/logic'
import { runFile } from '../exec'
import type { NetqFixture } from './fixture'

const WLAN_SUBGROUP = '19cbb8fa-5279-450e-9fac-8a3d5fedd0c1'
const WLAN_POWER_SAVING = '12bbebe6-58d6-4636-95bb-3217ef867c1a'

export async function readWlanInterfaces(): Promise<string> {
  return (await runFile('netsh.exe', ['wlan', 'show', 'interfaces'], 8000)).stdout
}

export async function readWlanNetworks(): Promise<string> {
  return (await runFile('netsh.exe', ['wlan', 'show', 'networks', 'mode=bssid'], 8000)).stdout
}

export async function readWlanPowerSaving(): Promise<WifiPowerSaving> {
  const { stdout } = await runFile('powercfg.exe', ['/query', 'SCHEME_CURRENT', WLAN_SUBGROUP, WLAN_POWER_SAVING], 8000)
  return parsePowerQuery(stdout)
}

/** Test fixture (safe mode only): each read of the link returns the next canned netsh output, looping. */
export function fixtureWifiReaders(wifi: NonNullable<NetqFixture['wifi']>): {
  readInterfaces: () => Promise<string>
  readNetworks: () => Promise<string>
  readPowerSaving: () => Promise<WifiPowerSaving>
} {
  let n = 0
  return {
    readInterfaces: async () => {
      const lines = wifi.interfaces[n % wifi.interfaces.length] as string[]
      n++
      return `${lines.join('\r\n')}\r\n`
    },
    readNetworks: async () => `${(wifi.networks ?? []).join('\r\n')}\r\n`,
    readPowerSaving: async () => wifi.powerSaving ?? { ac: 0, dc: 0 }
  }
}
