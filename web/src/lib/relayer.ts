import type { Hash } from 'viem'
import { execute } from '../../../sdk/src/actions'
import { quoteSpend, relay, RelayerClient, type RelayInfo, type RelayQuote, type RelayRequest } from '../../../sdk/src/relay'
import type { Round } from '../../../sdk/src/round'
import { network } from '../config'
import { publicClient } from './chain'
import { demoWallet } from './wallet'

export type Relayer = {
  /// 'service' is a relayer someone runs; 'built-in' is the test-network
  /// relayer whose key is published in this page.
  kind: 'service' | 'built-in'
  info: () => Promise<RelayInfo>
  /// What one spend of this round costs, with or without coin for the new address.
  quote: (round: Round, action: 'claim' | 'refund', wantGift: boolean) => Promise<RelayQuote>
  send: (req: RelayRequest) => Promise<Hash>
  /// Asks the relayer to make a round's buy; only a relayer that says it does, for rounds that named it as runner.
  run?: (round: bigint) => Promise<Hash>
}

let queue: Promise<unknown> = Promise.resolve()

export function getRelayer(): Relayer | null {
  if (network.relayerUrl) {
    const client = new RelayerClient(network.relayerUrl)
    return { kind: 'service', info: () => client.info(), quote: (round, action, wantGift) => client.quote(round.id, action, wantGift), send: (req) => client.send(req), run: (round) => client.run(round) }
  }
  if (network.test && network.demo) {
    // The demo relayer's coin is free test coin, so its fee does not have to pay for gas.
    const wallet = demoWallet(network.demo.relayerKey)
    const gift = BigInt(network.demo.gift ?? '0')
    const relayer = wallet.account!.address
    const info: RelayInfo = { chainId: network.chainId, shoal: network.shoal, relayer, feeBps: network.demo.feeBps, gift: gift.toString(), runsBuys: true, privateBuys: false, runner: relayer }
    const ctx = { publicClient, wallet, shoal: network.shoal, registry: network.registry, chainId: network.chainId, feeBps: network.demo.feeBps, gift, coverGas: false }
    return {
      kind: 'built-in',
      info: async () => info,
      quote: (round, action, wantGift) => quoteSpend({ ...ctx, relayer }, round, action, wantGift),
      // One at a time: the key is shared, and two sends at once would collide.
      send: (req) => {
        const next = queue.then(
          () => relay(ctx, req),
          () => relay(ctx, req),
        )
        queue = next.catch(() => undefined)
        return next
      },
      run: (round) => {
        const job = () => execute({ publicClient, wallet, shoal: network.shoal }, round)
        const next = queue.then(job, job)
        queue = next.catch(() => undefined)
        return next
      },
    }
  }
  return null
}
