import { isAddress, type Address, type Hash, type PublicClient, type WalletClient } from 'viem'
import { shoalAbi } from './abi.js'
import { ACTION_CLAIM, ACTION_REFUND, MAX_FEE_BPS } from './constants.js'
import { estimateSell } from './openfour.js'
import { messageFor, proofFromJson, proofToJson, spendScope, type Pass, type Proof } from './proof.js'
import { readRound, type Round } from './round.js'

/// What a ticket holder hands to a relayer. It holds nothing secret: the proof
/// is about to be public anyway, and it names where the money goes.
export type RelayRequest = {
  chainId: number
  shoal: Address
  round: string
  action: 'claim' | 'refund'
  to: Address
  relayer: Address
  fee: string
  /// Native coin the relayer adds for `to` with a claim, in wei.
  gift: string
  proof: Pass['proof']
}

export type RelayInfo = {
  chainId: number
  shoal: Address
  relayer: Address
  /// The relayer's own fee, as a part of what the ticket pays out.
  feeBps: number
  /// The most native coin the relayer will add to a claim, in wei.
  gift: string
}

/// What a relayer asks for one spend, and the gift it will add.
export type RelayQuote = { fee: bigint; gift: bigint }

export type RelayContext = {
  publicClient: PublicClient
  wallet: WalletClient
  shoal: Address
  registry: Address
  chainId: number
  feeBps: number
  /// The most native coin to add to a claim.
  gift: bigint
  /// What the relayer adds on top of a gift's value when it prices it.
  giftMarginBps?: number
}

const DEFAULT_MARGIN_BPS = 2_500
/// A gift smaller than this pays for nothing and is left out.
const SMALLEST_GIFT = 10n ** 12n

export function relayRequest(
  chainId: number,
  shoal: Address,
  round: bigint,
  action: 'claim' | 'refund',
  to: Address,
  relayer: Address,
  quote: RelayQuote,
  proof: Proof,
): RelayRequest {
  return { chainId, shoal, round: round.toString(), action, to, relayer, fee: quote.fee.toString(), gift: quote.gift.toString(), proof: proofToJson(proof) }
}

/// The relayer's own fee for one spend: `feeBps` of what the ticket pays out.
export function relayFee(feeBps: number, base: bigint): bigint {
  return (base * BigInt(feeBps)) / 10_000n
}

/// What this relayer asks for one spend of a round. With `wantGift`, a claim
/// also carries native coin for the new address; the relayer is paid for it in
/// tokens, at what OpenFour would pay for them now plus a margin, and never
/// more than the contract's fee limit allows.
export async function quoteSpend(
  ctx: Pick<RelayContext, 'publicClient' | 'registry' | 'feeBps' | 'gift' | 'giftMarginBps'> & { relayer: Address },
  round: Round,
  action: 'claim' | 'refund',
  wantGift: boolean,
): Promise<RelayQuote> {
  const base = relayFee(ctx.feeBps, action === 'claim' ? round.tokensPerTicket : round.ticketSize)
  if (action === 'refund' || !wantGift || ctx.gift === 0n) return { fee: base, gift: 0n }
  const share = round.tokensPerTicket
  const room = (share * MAX_FEE_BPS) / 10_000n - base
  const worth = await estimateSell(ctx.publicClient, ctx.registry, round.token, share, ctx.relayer)
  if (room <= 0n || worth === null) return { fee: base, gift: 0n }
  const margin = BigInt(10_000 + (ctx.giftMarginBps ?? DEFAULT_MARGIN_BPS))
  // Tokens that sell for the gift plus the margin, rounded up.
  const cost = (ctx.gift * margin * share + (worth * 10_000n - 1n)) / (worth * 10_000n)
  if (cost <= room) return { fee: base + cost, gift: ctx.gift }
  const gift = (room * worth * 10_000n) / (share * margin)
  return gift < SMALLEST_GIFT ? { fee: base, gift: 0n } : { fee: base + room, gift }
}

export class RelayRefused extends Error {}

/// Checks a request and sends it. Used by the relayer service and by the
/// relayer built into the test-network demo; both pay gas and take the fee the
/// proof names. A relayer cannot change where the money goes: the proof would
/// stop verifying.
export async function relay(ctx: RelayContext, req: RelayRequest): Promise<Hash> {
  const account = ctx.wallet.account
  const me = account?.address
  if (!account || !me) throw new RelayRefused('The relayer has no account.')
  if (req === null || typeof req !== 'object') throw new RelayRefused('Bad request.')
  if (req.chainId !== ctx.chainId) throw new RelayRefused('Wrong chain.')
  if (typeof req.shoal !== 'string' || req.shoal.toLowerCase() !== ctx.shoal.toLowerCase()) throw new RelayRefused('Wrong contract.')
  if (req.action !== 'claim' && req.action !== 'refund') throw new RelayRefused('Unknown action.')
  if (typeof req.to !== 'string' || !isAddress(req.to)) throw new RelayRefused('Bad recipient.')
  if (typeof req.relayer !== 'string' || req.relayer.toLowerCase() !== me.toLowerCase()) throw new RelayRefused('The proof names another relayer.')
  if (typeof req.round !== 'string' || !/^\d{1,30}$/.test(req.round)) throw new RelayRefused('Bad round.')
  if (typeof req.fee !== 'string' || !/^\d{1,60}$/.test(req.fee)) throw new RelayRefused('Bad fee.')
  if (typeof req.gift !== 'string' || !/^\d{1,30}$/.test(req.gift)) throw new RelayRefused('Bad gift.')

  let proof: Proof
  try {
    proof = proofFromJson(req.proof)
  } catch (e) {
    throw new RelayRefused((e as Error).message)
  }
  const id = BigInt(req.round)
  const fee = BigInt(req.fee)
  const gift = BigInt(req.gift)
  const round = await readRound(ctx.publicClient, ctx.shoal, id)
  const wanted = req.action === 'claim' ? 'Bought' : 'Failed'
  if (round.state !== wanted) throw new RelayRefused(`The round is ${round.state}; a ${req.action} needs ${wanted}.`)
  const base = relayFee(ctx.feeBps, req.action === 'claim' ? round.tokensPerTicket : round.ticketSize)
  if (fee < base) throw new RelayRefused('The fee is below what this relayer asks.')
  if (gift !== 0n) {
    if (req.action === 'refund') throw new RelayRefused('A refund carries no gift.')
    if (gift > ctx.gift) throw new RelayRefused('The gift is more than this relayer adds.')
    // The tokens paid on top of the relayer's own fee must sell for the gift.
    const worth = await estimateSell(ctx.publicClient, ctx.registry, round.token, round.tokensPerTicket, me)
    if (worth === null) throw new RelayRefused('This token cannot be priced now, so no gift can be added.')
    if ((fee - base) * worth < gift * round.tokensPerTicket) throw new RelayRefused('The fee does not cover the gift.')
  }
  const action = req.action === 'claim' ? ACTION_CLAIM : ACTION_REFUND
  if (proof.message !== messageFor(action, req.to, me, fee, gift)) throw new RelayRefused('The proof does not sign this request.')
  if (proof.scope !== spendScope(ctx.chainId, ctx.shoal, id)) throw new RelayRefused('The proof is for another round.')

  let request
  try {
    ;({ request } =
      req.action === 'claim'
        ? await ctx.publicClient.simulateContract({ address: ctx.shoal, abi: shoalAbi, functionName: 'claim', args: [id, proof, req.to, me, fee, gift], value: gift, account })
        : await ctx.publicClient.simulateContract({ address: ctx.shoal, abi: shoalAbi, functionName: 'refund', args: [id, proof, req.to, me, fee], account }))
  } catch (e) {
    const cause = (e as { cause?: { data?: { errorName?: string }; message?: string } }).cause
    const name = cause?.data?.errorName
    if (!name && /insufficient funds|exceeds the balance/i.test(`${(e as Error).message} ${cause?.message ?? ''}`)) throw new RelayRefused('The relayer is out of coin.')
    throw new RelayRefused(name ? `The contract refuses: ${name}.` : 'The contract refuses this request.')
  }
  const hash = await ctx.wallet.writeContract(request as never)
  const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`Transaction ${hash} failed.`)
  return hash
}

/// Talks to a relayer service over HTTP.
export class RelayerClient {
  private readonly base: string
  constructor(url: string) {
    this.base = url.replace(/\/$/, '')
  }

  async info(): Promise<RelayInfo> {
    const r = await fetch(`${this.base}/info`)
    if (!r.ok) throw new Error(`The relayer answered ${r.status}.`)
    return (await r.json()) as RelayInfo
  }

  async quote(round: bigint, action: 'claim' | 'refund', wantGift: boolean): Promise<RelayQuote> {
    const r = await fetch(`${this.base}/quote?round=${round}&action=${action}&gift=${wantGift ? 1 : 0}`)
    const body = (await r.json().catch(() => ({}))) as { fee?: string; gift?: string; error?: string }
    if (!r.ok || typeof body.fee !== 'string' || typeof body.gift !== 'string') throw new Error(body.error ?? `The relayer answered ${r.status}.`)
    return { fee: BigInt(body.fee), gift: BigInt(body.gift) }
  }

  async send(req: RelayRequest): Promise<Hash> {
    const r = await fetch(`${this.base}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(req),
    })
    const body = (await r.json().catch(() => ({}))) as { hash?: Hash; error?: string }
    if (!r.ok || !body.hash) throw new Error(body.error ?? `The relayer answered ${r.status}.`)
    return body.hash
  }
}
