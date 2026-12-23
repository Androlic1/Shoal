import { createPublicClient, fallback, http, type Chain, type PublicClient } from 'viem'
import { network } from '../config'

export const chain: Chain = {
  id: network.chainId,
  name: network.name,
  nativeCurrency: { name: network.currency, symbol: network.currency, decimals: 18 },
  rpcUrls: { default: { http: network.rpc } },
  blockExplorers: network.explorer ? { default: { name: 'Explorer', url: network.explorer } } : undefined,
}

export const publicClient: PublicClient = createPublicClient({
  chain,
  transport: fallback(network.rpc.map((url) => http(url, { timeout: 15_000 }))),
  pollingInterval: 3_000,
})

export function txUrl(hash: string): string | null {
  return network.explorer ? `${network.explorer}/tx/${hash}` : null
}

export function addressUrl(address: string): string | null {
  return network.explorer ? `${network.explorer}/address/${address}` : null
}

/// The chain's own clock: the time of its latest block, moved on by the time
/// that has passed here since it was read.
let offset = 0
export async function syncClock(): Promise<void> {
  const block = await publicClient.getBlock()
  offset = Number(block.timestamp) - Math.floor(Date.now() / 1000)
}
export function chainNow(): number {
  return Math.floor(Date.now() / 1000) + offset
}
