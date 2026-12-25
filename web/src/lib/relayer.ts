import type { Hash } from 'viem'
import { execute } from '../../../sdk/src/actions'
import { makeLaunchSigner, type LaunchRequest, type SignedLaunch } from '../../../sdk/src/launch'
import { after, MAX_HOLD_AHEAD, quoteSpend, randomDelay, relay, RelayerClient, requestOpensIn, TOO_FAR_AHEAD, type Held, type RelayInfo, type RelayQuote, type RelayRequest } from '../../../sdk/src/relay'
import type { Round } from '../../../sdk/src/round'
import { network } from '../config'
import { publicClient } from './chain'
import { demoWallet } from './wallet'

export type Relayer = {
  /// 'service' is a relayer someone runs; 'built-in' is the test-network
  /// relayer whose key is published in this page.
  kind: 'service' | 'built-in'
  info: () => Promise<RelayInfo>
  /// What the claim of one part of this round's shares costs, with or without coin for the new address.
  quote: (round: Round, action: 'claim', wantGift: boolean, part?: number) => Promise<RelayQuote>
  send: (req: RelayRequest) => Promise<Hash>
  /// Asks the relayer to make a round's buy; only a relayer that says it does, for rounds that named it as runner.
  run?: (round: bigint) => Promise<Hash>
  /// Hands over a request to be sent at a random moment within `within` seconds; only a relayer whose info names a longest delay.
  sendLater?: (req: RelayRequest, within: number) => Promise<{ id: string; by: number }>
  held?: (id: string) => Promise<Held>
  /// Signs the creation of a sealed launch for the wallet that will send it; only a relayer whose info says it signs launches.
  launchSignature?: (req: LaunchRequest) => Promise<SignedLaunch>
}

/// What the built-in relayer holds; it lives in this page, so it is gone when the page is closed.
const heldHere = new Map<string, Held>()

let queue: Promise<unknown> = Promise.resolve()

export function getRelayer(): Relayer | null {
  if (network.relayerUrl) {
    const client = new RelayerClient(network.relayerUrl)
    return { kind: 'service', info: () => client.info(), quote: (round, action, wantGift, part) => client.quote(round.id, action, wantGift, part ?? 0), send: (req) => client.send(req), run: (round) => client.run(round), sendLater: (req, within) => client.sendLater(req, within), held: (id) => client.held(id), launchSignature: (req) => client.launchSignature(req) }
  }
  if (network.test && network.demo) {
    // The demo relayer's coin is free test coin, so its fee does not have to pay for gas.
    const wallet = demoWallet(network.demo.relayerKey)
    const gift = BigInt(network.demo.gift ?? '0')
    const relayer = wallet.account!.address
    const info: RelayInfo = { chainId: network.chainId, shoal: network.shoal, relayer, feeBps: network.demo.feeBps, gift: gift.toString(), runsBuys: true, privateBuys: false, runner: relayer, maxDelay: 600 }
    const ctx = { publicClient, wallet, shoal: network.shoal, registry: network.registry, chainId: network.chainId, feeBps: network.demo.feeBps, gift, coverGas: false }
    // On a local copy of a chain the page also stands in for the launch signer, with the key that copy was set up with.
    const sealed = network.sealed
    const launches = makeLaunchSigner(publicClient, network.registry, network.shoal, {
      key: sealed?.signerKey,
      signing: sealed ? { presetId: BigInt(sealed.presetId), maxSupply: BigInt(sealed.maxSupply), saleAmount: BigInt(sealed.saleAmount), raiseAmount: BigInt(sealed.raiseAmount) } : undefined,
      perAddress: 1000,
      perHour: 1000,
      localCopy: true,
    })
    return {
      kind: 'built-in',
      info: async () => ({ ...info, signsLaunches: await launches.open() }),
      launchSignature: (req) => launches.sign('page', req),
      quote: (round, action, wantGift, part) => quoteSpend({ ...ctx, relayer }, round, action, wantGift, part ?? 0),
      // One at a time: the key is shared, and two sends at once would collide.
      send: (req) => {
        const next = queue.then(
          () => relay(ctx, req),
          () => relay(ctx, req),
        )
        queue = next.catch(() => undefined)
        return next
      },
      sendLater: async (req, within) => {
        // Checked now, sent later. This relayer is the page itself: the tab has to stay open until then.
        await relay(ctx, req, true)
        const opensIn = await requestOpensIn(ctx, req)
        if (opensIn > MAX_HOLD_AHEAD) throw new Error(TOO_FAR_AHEAD)
        const id = crypto.randomUUID()
        const entry: Held = { state: 'waiting', by: Math.ceil(Date.now() / 1000) + opensIn + Math.ceil(within) }
        heldHere.set(id, entry)
        const send = () => {
          const job = () => relay(ctx, req)
          const next = queue.then(job, job)
          queue = next.catch(() => undefined)
          next.then(
            (hash) => Object.assign(entry, { state: 'sent', hash }),
            (e: unknown) => Object.assign(entry, { state: 'dropped', error: (e as Error).message }),
          )
        }
        // Where the round keeps its shares back, the moment is picked once claims are open, by the chain's own clock.
        const wait = (left: number): void => {
          if (left > 0) return after(Math.min(left, 15) * 1000, () => void requestOpensIn(ctx, req).then(wait, () => wait(15)))
          entry.by = Math.ceil(Date.now() / 1000) + Math.ceil(within)
          after(randomDelay(within), send)
        }
        wait(opensIn)
        return { id, by: entry.by }
      },
      held: async (id) => {
        const h = heldHere.get(id)
        if (!h) throw new Error('No such held request.')
        return { ...h }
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
