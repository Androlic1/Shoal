import type { Hash } from 'viem'
import { relay, RelayerClient, type RelayInfo, type RelayRequest } from '../../../sdk/src/relay'
import { network } from '../config'
import { publicClient } from './chain'
import { demoWallet } from './wallet'

export type Relayer = {
  /// 'service' is a relayer someone runs; 'built-in' is the test-network
  /// relayer whose key is published in this page.
  kind: 'service' | 'built-in'
  info: () => Promise<RelayInfo>
  send: (req: RelayRequest) => Promise<Hash>
}

let queue: Promise<unknown> = Promise.resolve()

export function getRelayer(): Relayer | null {
  if (network.relayerUrl) {
    const client = new RelayerClient(network.relayerUrl)
    return { kind: 'service', info: () => client.info(), send: (req) => client.send(req) }
  }
  if (network.test && network.demo) {
    const wallet = demoWallet(network.demo.relayerKey)
    const info: RelayInfo = { chainId: network.chainId, shoal: network.shoal, relayer: wallet.account!.address, feeBps: network.demo.feeBps }
    const ctx = { publicClient, wallet, shoal: network.shoal, chainId: network.chainId, feeBps: network.demo.feeBps }
    return {
      kind: 'built-in',
      info: async () => info,
      // One at a time: the key is shared, and two sends at once would collide.
      send: (req) => {
        const next = queue.then(
          () => relay(ctx, req),
          () => relay(ctx, req),
        )
        queue = next.catch(() => undefined)
        return next
      },
    }
  }
  return null
}
