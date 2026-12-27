import { isAddress, type Address, type Hash, type PublicClient, type WalletClient } from 'viem'
import { shoalAbi } from './abi.js'
import { ACTION_CLAIM, MAX_FEE_BPS } from './constants.js'
import { estimateSell } from './openfour.js'
import type { LaunchRequest, SignedLaunch } from './launch.js'
import { messageFor, proofFromJson, proofToJson, spendScope, type Pass, type Proof } from './proof.js'
import { partOpensAt, partShare, readRound, type Round } from './round.js'

/// What a ticket holder hands to a relayer. It holds nothing secret: the proof
/// is about to be public anyway, and it names where the money goes.
///
/// Only claims are relayed. A failed round pays each wallet back to itself,
/// by a call anyone may send, so a refund has nothing for a relayer to hide.
export type RelayRequest = {
  chainId: number
  shoal: Address
  round: string
  action: 'claim'
  /// Which part of the share is claimed, counted from 0; the first if absent.
  part?: number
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
  /// Whether the relayer makes a round's buy when asked, and whether it sends that buy through a private endpoint.
  runsBuys?: boolean
  privateBuys?: boolean
  /// The address its buys come from. A round that names it as runner is one this relayer will buy for.
  runner?: Address
  /// The longest it will hold a request before sending it, in seconds; absent if it does not hold requests.
  maxDelay?: number
  /// Whether it signs the creation of a sealed launch, where a test network's OpenFour Core takes its signature.
  signsLaunches?: boolean
}

/// A request a relayer holds, to send at a moment of its own choosing.
export type Held = { state: 'waiting' | 'sent' | 'dropped'; by: number; hash?: Hash; error?: string }

/// A relayer holds a claim only if it can be sent within this many seconds.
/// The fee is fixed when the proof is made, and what the token sells for
/// months later says little about whether that fee still covers the sending;
/// a later part is handed over nearer its time.
export const MAX_HOLD_AHEAD = 35 * 86_400

export const TOO_FAR_AHEAD = `This part opens too far ahead for a relayer to hold its claim. Hand it over within ${MAX_HOLD_AHEAD / 86_400} days of its time.`

/// Runs `fn` after `ms` milliseconds, however many. A single timer cannot wait
/// longer than about 24 days; this one waits in steps. In node the timer does
/// not keep the process alive.
export function after(ms: number, fn: () => void): void {
  const step = Math.min(Math.max(ms, 0), 2_000_000_000)
  const timer = setTimeout(() => (ms > step ? after(ms - step, fn) : fn()), step) as unknown as { unref?: () => void }
  timer.unref?.()
}

/// A moment chosen at random between a few seconds from now and `within` seconds from now, as a delay in milliseconds.
export function randomDelay(within: number): number {
  const least = Math.min(15, within)
  const r = crypto.getRandomValues(new Uint32Array(1))[0]! / 2 ** 32
  return Math.round((least + r * (within - least)) * 1000)
}

/// What a relayer asks for one claim, and the gift it will add. `opensAt` is
/// there for a part that is not paid right after the buy: the time, in
/// seconds, from which its claims can be sent.
export type RelayQuote = { fee: bigint; gift: bigint; opensAt?: number }

export type RelayContext = {
  publicClient: PublicClient
  wallet: WalletClient
  shoal: Address
  registry: Address
  chainId: number
  feeBps: number
  /// The most native coin to add to a claim.
  gift: bigint
  /// What the relayer adds on top of its costs, the gift and the gas it
  /// charges for, when it prices them in tokens. It is the room the token's
  /// price has to fall before the relayer stops serving.
  marginBps?: number
  /// Whether the fee must also pay for the transaction's gas. On by default.
  /// The relayer built into the test-network demo turns it off: its coin is free.
  coverGas?: boolean
  /// The gas price to reckon with, in wei; the network's own if not given. A
  /// relayer that charges for gas sets it, so that its quote for a round is
  /// the same at every moment.
  gasPrice?: bigint
  /// The most gas one relayed transaction may use. A recipient that runs code
  /// when it is paid cannot make the relayer pay for more than this.
  gasLimit?: bigint
  /// The lowest gas price a transaction is sent at, in wei; MIN_SEND_PRICE if not given.
  minSendPrice?: bigint
}

export const DEFAULT_MARGIN_BPS = 2_500
const DEFAULT_GAS_LIMIT = 700_000n
/// What a claim with a real proof uses, rounded up; used to price gas before the proof exists.
export const SPEND_GAS = 420_000n
/// The lowest gas price a relayed transaction is sent at: 0.1 gwei, what BNB Chain's validators take. A node now and
/// then answers a gas price of nothing. A transaction priced at nothing is never included, and every later
/// transaction of the relayer waits behind it; this happened on the test network, where two such transactions held
/// back eleven claims.
export const MIN_SEND_PRICE = 100_000_000n
/// How long a sent transaction is waited for before it is sent again, at twice the price, in its own place.
const RESEND_AFTER = 45_000

/// The price to send at: what the node asks, and never less than the floor.
export function sendPrice(asked: bigint, floor: bigint = MIN_SEND_PRICE): bigint {
  return asked > floor ? asked : floor
}

/// What one relayed spend costs the relayer in gas, in wei; zero if the fee need not cover it.
async function gasCost(ctx: Pick<RelayContext, 'publicClient' | 'coverGas' | 'gasPrice'>): Promise<bigint> {
  if (ctx.coverGas === false) return 0n
  return SPEND_GAS * (ctx.gasPrice ?? (await ctx.publicClient.getGasPrice()))
}

const OTHER_ASSET = 'This round is paid in another asset, which this relayer cannot weigh against its costs in the native coin. Send the transaction from a wallet instead.'
const ONLY_CLAIMS = 'This relayer sends claims only. A failed round pays each wallet back to itself: anyone may send that call from a wallet.'
const NO_SUCH_PART = 'This round has no such part.'
const TOO_SMALL = 'The tickets of this round are too small for this relayer to cover its costs. Send the transaction from a wallet instead.'
const NO_PRICE = 'This token cannot be priced now, so this relayer cannot tell whether the fee covers its costs. Send the transaction from a wallet instead.'
const PRICE_FELL_GIFT =
  'The fee does not cover the gift: at the price the token sells for now, the tokens it adds are worth less than the coin this relayer would add. Claim without the gift, or send the transaction from a wallet.'
const PRICE_FELL_GAS =
  'The fee does not cover the cost of sending this: at the price the token sells for now, the tokens it adds are worth less than the gas. Send the transaction from a wallet instead.'
/// A gift smaller than this pays for nothing and is left out.
const SMALLEST_GIFT = 10n ** 12n

export function relayRequest(
  chainId: number,
  shoal: Address,
  round: bigint,
  action: 'claim',
  to: Address,
  relayer: Address,
  quote: RelayQuote,
  proof: Proof,
  part = 0,
): RelayRequest {
  return {
    chainId,
    shoal,
    round: round.toString(),
    action,
    ...(part === 0 ? {} : { part }),
    to,
    relayer,
    fee: quote.fee.toString(),
    gift: quote.gift.toString(),
    proof: proofToJson(proof),
  }
}

/// The part a request names: 0 if it names none; null if what it names is no part of the round.
function partOf(req: Pick<RelayRequest, 'part'>, round: Pick<Round, 'parts'>): number | null {
  const part = req.part ?? 0
  return typeof part === 'number' && Number.isInteger(part) && part >= 0 && part < Math.max(round.parts, 1) ? part : null
}

/// The relayer's own fee for one spend: `feeBps` of what the ticket pays out.
export function relayFee(feeBps: number, base: bigint): bigint {
  return (base * BigInt(feeBps)) / 10_000n
}

/// What a relayer asks for the claim of one part of a round's shares, and the
/// gift it adds, reckoned from values that never move once the round has
/// bought: the part's share, what the round paid for a ticket, and the
/// relayer's own settings. No price of the moment goes into it, so every
/// holder of a round is quoted the same fee and the same gift for the same
/// part, whenever they ask. A fee that followed the token's price would be
/// the same for the claims one holder asked for in one sitting and different
/// for a holder who asked an hour later; published with each claim, it would
/// tie the parts of a ticket together and date the asking.
///
/// The fee is the relayer's own part of the share, plus tokens for its costs:
/// the gas, if it charges for it, and the gift, both with the margin on top
/// and both turned into tokens at the price the round itself bought at. Gas
/// and a gift cost the same for a part as for a whole share, so in a round
/// with many parts they weigh more against each claim. The whole fee never
/// exceeds the contract's limit. If the gas does not fit under it the relayer
/// does not serve the round; if the gift does not fit, the gift is cut to
/// what the room under the limit pays for, and left out when that is too
/// little to be worth sending.
export function fixedQuote(
  terms: Pick<RelayContext, 'feeBps' | 'gift' | 'marginBps'>,
  round: Pick<Round, 'parts' | 'quote' | 'ticketSize' | 'backPerTicket' | 'tokensPerTicket'>,
  part: number,
  wantGift: boolean,
  gas: bigint,
): { fee: bigint; gift: bigint } {
  if (partOf({ part }, round) === null) throw new RelayRefused(NO_SUCH_PART)
  // The round's own price is in its own asset. For another asset than the
  // native coin that says nothing about gas or a gift, so such a round is
  // served only by a relayer that does not charge for gas, and without a gift.
  if (round.quote && gas > 0n) throw new RelayRefused(OTHER_ASSET)
  const { tokens: share } = partShare(round, part)
  const base = relayFee(terms.feeBps, share)
  const gift = wantGift && !round.quote ? terms.gift : 0n
  if (gas === 0n && gift === 0n) return { fee: base, gift: 0n }
  // What the round paid for one ticket's tokens: the ticket less what the buy left unspent.
  const paid = round.ticketSize - round.backPerTicket
  if (paid <= 0n || round.tokensPerTicket === 0n) throw new RelayRefused(NO_PRICE)
  const margin = BigInt(10_000 + (terms.marginBps ?? DEFAULT_MARGIN_BPS))
  // Tokens the round paid `wei` and the margin for, rounded up.
  const tokensFor = (wei: bigint) => (wei * margin * round.tokensPerTicket + (paid * 10_000n - 1n)) / (paid * 10_000n)
  const limit = (share * MAX_FEE_BPS) / 10_000n
  const plain = base + tokensFor(gas)
  if (plain > limit) throw new RelayRefused(TOO_SMALL)
  if (gift === 0n) return { fee: plain, gift: 0n }
  const room = limit - plain
  const cost = tokensFor(gift)
  if (cost <= room) return { fee: plain + cost, gift }
  // The coin the room pays for, rounded down.
  const less = (room * paid * 10_000n) / (round.tokensPerTicket * margin)
  return less < SMALLEST_GIFT ? { fee: plain, gift: 0n } : { fee: plain + room, gift: less }
}

/// Refuses unless `extra` tokens of a part's share sell on OpenFour now for at
/// least `costs`, the coin the relayer lays out. The quote never follows the
/// price; this is what keeps a relayer from adding coin for tokens that have
/// lost their worth since the round bought them.
async function mustCover(
  ctx: Pick<RelayContext, 'publicClient' | 'registry'>,
  round: Pick<Round, 'token' | 'quote'>,
  share: bigint,
  extra: bigint,
  costs: bigint,
  withGift: boolean,
  me: Address,
): Promise<void> {
  if (costs === 0n) return
  if (round.quote) throw new RelayRefused(OTHER_ASSET)
  const worth = await estimateSell(ctx.publicClient, ctx.registry, round.token, share, me)
  if (worth === null) throw new RelayRefused(NO_PRICE)
  if (extra * worth < costs * share) throw new RelayRefused(withGift ? PRICE_FELL_GIFT : PRICE_FELL_GAS)
}

/// What this relayer asks for the claim of one part of a round's shares, see
/// `fixedQuote`. With `wantGift`, a claim also carries native coin for the new
/// address. The answer is the same whenever it is asked. What can change is
/// whether there is an answer: where the relayer lays out coin, it refuses
/// while the token sells for too little to cover that coin.
export async function quoteSpend(
  ctx: Pick<RelayContext, 'publicClient' | 'registry' | 'feeBps' | 'gift' | 'marginBps' | 'coverGas' | 'gasPrice'> & { relayer: Address },
  round: Round,
  action: 'claim',
  wantGift: boolean,
  part = 0,
): Promise<RelayQuote> {
  if (action !== 'claim') throw new RelayRefused(ONLY_CLAIMS)
  if (partOf({ part }, round) === null) throw new RelayRefused(NO_SUCH_PART)
  const gas = await gasCost(ctx)
  const quote = fixedQuote(ctx, round, part, wantGift, gas)
  const share = partShare(round, part).tokens
  await mustCover(ctx, round, share, quote.fee - relayFee(ctx.feeBps, share), quote.gift + gas, quote.gift !== 0n, ctx.relayer)
  const opens = (round.claimDelay > 0 || part > 0) && round.claimsOpenAt > 0n ? { opensAt: Number(partOpensAt(round, part)) } : {}
  return { ...quote, ...opens }
}

export class RelayRefused extends Error {}

/// The round keeps its shares back and the time has not come. A request
/// handed over to be sent later is kept until then; one to be sent at once is
/// refused.
export class ClaimsNotOpen extends RelayRefused {
  constructor(
    readonly opensIn: number,
    opensAt: bigint,
  ) {
    super(`These claims open at ${new Date(Number(opensAt) * 1000).toISOString().replace('.000Z', 'Z')}. Ask for the claim to be sent later, or send it then.`)
  }
}

/// Seconds until a part of a round's shares can be claimed, by the chain's own
/// clock: zero for a part that is paid right after the buy, and once the time
/// has come.
export async function claimsOpenIn(client: PublicClient, round: Pick<Round, 'claimDelay' | 'claimsOpenAt'> & { partInterval?: number }, part = 0): Promise<number> {
  if ((round.claimDelay === 0 && part === 0) || round.claimsOpenAt === 0n) return 0
  const at = round.claimsOpenAt + BigInt(part) * BigInt(round.partInterval ?? 0)
  const now = (await client.getBlock()).timestamp
  return now >= at ? 0 : Number(at - now)
}

/// The same for the round a request names; zero for a request that names no round that can be read.
export async function requestOpensIn(ctx: Pick<RelayContext, 'publicClient' | 'shoal'>, req: RelayRequest): Promise<number> {
  if (req === null || typeof req !== 'object' || typeof req.round !== 'string' || !/^\d{1,30}$/.test(req.round)) return 0
  const round = await readRound(ctx.publicClient, ctx.shoal, BigInt(req.round))
  return claimsOpenIn(ctx.publicClient, round, partOf(req, round) ?? 0)
}

/// Whether the claim a request asks for is already on the chain, paid to the address it names.
export async function alreadyPaid(ctx: Pick<RelayContext, 'publicClient' | 'shoal'>, req: RelayRequest): Promise<boolean> {
  const paidTo = await ctx.publicClient.readContract({ address: ctx.shoal, abi: shoalAbi, functionName: 'paidTo', args: [BigInt(req.round), BigInt(req.proof.nullifier)] })
  return BigInt(paidTo) !== 0n && BigInt(paidTo) === BigInt(req.to)
}

/// What a relayer does with a held request whose sending failed for the
/// `fails`-th time. A failure that is not a refusal is the network's, not the
/// request's: the transaction may have gone out all the same, so the chain is
/// asked first, and otherwise the request is tried again, a few times at most.
export async function afterFailure(ctx: Pick<RelayContext, 'publicClient' | 'shoal'>, req: RelayRequest, e: unknown, fails: number): Promise<'sent' | 'again' | 'dropped'> {
  const refused = e instanceof RelayRefused
  if (refused && !(fails > 1 && /TicketAlreadySpent/.test(e.message))) return 'dropped'
  const paid = await alreadyPaid(ctx, req).catch(() => false)
  if (paid) return 'sent'
  return !refused && fails <= 3 ? 'again' : 'dropped'
}

/// Checks a request and sends it. Used by the relayer service and by the
/// relayer built into the test-network demo; both pay gas and take the fee the
/// proof names. A relayer cannot change where the money goes: the proof would
/// stop verifying.
/// With `checkOnly` everything is checked and simulated and nothing is sent.
/// For a round whose claims are not open yet, a request to send is refused
/// with `ClaimsNotOpen`; with `checkOnly` it is checked as far as can be
/// before the time (the chain would refuse a simulation), and in full when it
/// is sent.
export async function relay(ctx: RelayContext, req: RelayRequest, checkOnly = false): Promise<Hash> {
  const account = ctx.wallet.account
  const me = account?.address
  if (!account || !me) throw new RelayRefused('The relayer has no account.')
  if (req === null || typeof req !== 'object') throw new RelayRefused('Bad request.')
  if (req.chainId !== ctx.chainId) throw new RelayRefused('Wrong chain.')
  if (typeof req.shoal !== 'string' || req.shoal.toLowerCase() !== ctx.shoal.toLowerCase()) throw new RelayRefused('Wrong contract.')
  if ((req.action as string) === 'refund') throw new RelayRefused(ONLY_CLAIMS)
  if (req.action !== 'claim') throw new RelayRefused('Unknown action.')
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
  if (round.state !== 'Bought') throw new RelayRefused(`The round is ${round.state}; a claim needs Bought.`)
  const part = partOf(req, round)
  if (part === null) throw new RelayRefused(NO_SUCH_PART)
  const opensIn = await claimsOpenIn(ctx.publicClient, round, part)
  if (opensIn > 0 && !checkOnly) throw new ClaimsNotOpen(opensIn, partOpensAt(round, part))
  const share = partShare(round, part).tokens
  const base = relayFee(ctx.feeBps, share)
  if (fee < base) throw new RelayRefused('The fee is below what this relayer asks.')
  if (gift > ctx.gift) throw new RelayRefused('The gift is more than this relayer adds.')
  if (gift !== 0n && gift < SMALLEST_GIFT) throw new RelayRefused('The gift is too small to be worth sending.')
  // What is paid on top of the relayer's own part must sell, now, for at least
  // the coin the relayer lays out: the gift and the gas. Any fee that does is
  // taken, whenever and however it was reckoned, so a proof made before the
  // quote was fixed is still served.
  await mustCover(ctx, round, share, fee - base, gift + (await gasCost(ctx)), gift !== 0n, me)
  if (proof.message !== messageFor(ACTION_CLAIM, req.to, me, fee, gift)) throw new RelayRefused('The proof does not sign this request.')
  if (proof.scope !== spendScope(ctx.chainId, ctx.shoal, id, part)) throw new RelayRefused('The proof is for another round or another part.')
  if (opensIn > 0) {
    // Before the time the contract refuses every claim, so the rest is read from it piece by piece.
    const [tree, paidTo] = await Promise.all([
      ctx.publicClient.readContract({ address: ctx.shoal, abi: shoalAbi, functionName: 'treeOf', args: [id] }),
      ctx.publicClient.readContract({ address: ctx.shoal, abi: shoalAbi, functionName: 'paidTo', args: [id, proof.nullifier] }),
    ])
    if (proof.merkleTreeRoot !== tree[0] || proof.merkleTreeDepth !== tree[1]) throw new RelayRefused('The contract refuses: WrongRoot.')
    if (BigInt(paidTo) !== 0n) throw new RelayRefused('The contract refuses: TicketAlreadySpent.')
    return '0x'
  }

  let request
  try {
    ;({ request } = await ctx.publicClient.simulateContract({
      address: ctx.shoal,
      abi: shoalAbi,
      functionName: 'claim',
      args: [id, part, proof, req.to, me, fee, gift],
      value: gift,
      account,
    }))
  } catch (e) {
    const cause = (e as { cause?: { data?: { errorName?: string }; message?: string } }).cause
    const name = cause?.data?.errorName
    if (!name && /insufficient funds|exceeds the balance/i.test(`${(e as Error).message} ${cause?.message ?? ''}`)) throw new RelayRefused('The relayer is out of coin.')
    throw new RelayRefused(name ? `The contract refuses: ${name}.` : 'The contract refuses this request.')
  }
  // A recipient may run code when it is paid. The gas is fixed before sending,
  // so that neither a hungry recipient nor one that changes its mind after the
  // simulation can cost the relayer more than the limit.
  const limit = ctx.gasLimit ?? DEFAULT_GAS_LIMIT
  let estimate: bigint
  try {
    estimate = await ctx.publicClient.estimateContractGas({
      address: ctx.shoal,
      abi: shoalAbi,
      functionName: 'claim',
      args: [id, part, proof, req.to, me, fee, gift],
      value: gift,
      account,
    })
  } catch {
    throw new RelayRefused('The contract refuses this request.')
  }
  if (estimate > limit) throw new RelayRefused('Paying this recipient takes more gas than this relayer spends on one request.')
  if (checkOnly) return '0x'
  const padded = (estimate * 12n) / 10n
  // The price and the place in the relayer's order are set here and not left to the wallet's defaults, so that a
  // node's passing answer of nothing cannot price the transaction at nothing, and so that a transaction that is
  // not included in time can be sent again in the same place instead of blocking those that follow.
  const price = sendPrice(await ctx.publicClient.getGasPrice().catch(() => 0n), ctx.minSendPrice)
  const nonce = await ctx.publicClient.getTransactionCount({ address: me, blockTag: 'pending' })
  const { maxFeePerGas: _a, maxPriorityFeePerGas: _b, gasPrice: _c, type: _d, ...call } = request as Record<string, unknown>
  const send = (gasPrice: bigint) => ctx.wallet.writeContract({ ...call, gas: padded > limit ? limit : padded, gasPrice, nonce, type: 'legacy' } as never)
  let hash = await send(price)
  let receipt
  try {
    receipt = await ctx.publicClient.waitForTransactionReceipt({ hash, timeout: RESEND_AFTER })
  } catch (e) {
    if (!/Timed out|WaitForTransactionReceiptTimeout/i.test(`${(e as Error).name} ${(e as Error).message}`)) throw e
    // If the first went through meanwhile, the node refuses the second for its place and the first is waited for.
    hash = await send(price * 2n).catch(() => hash)
    receipt = await ctx.publicClient.waitForTransactionReceipt({ hash, timeout: RESEND_AFTER * 2 })
  }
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

  async quote(round: bigint, action: 'claim', wantGift: boolean, part = 0): Promise<RelayQuote> {
    const r = await fetch(`${this.base}/quote?round=${round}&action=${action}&gift=${wantGift ? 1 : 0}${part === 0 ? '' : `&part=${part}`}`)
    const body = (await r.json().catch(() => ({}))) as { fee?: string; gift?: string; claimsOpenAt?: number; error?: string }
    if (!r.ok || typeof body.fee !== 'string' || typeof body.gift !== 'string') throw new Error(body.error ?? `The relayer answered ${r.status}.`)
    return { fee: BigInt(body.fee), gift: BigInt(body.gift), ...(typeof body.claimsOpenAt === 'number' ? { opensAt: body.claimsOpenAt } : {}) }
  }

  /// Asks the relayer to make a round's buy. Anyone may make it; a relayer with
  /// a private endpoint makes it without showing it in the public mempool.
  async run(round: bigint): Promise<Hash> {
    const r = await fetch(`${this.base}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ round: round.toString() }) })
    const body = (await r.json().catch(() => ({}))) as { hash?: Hash; error?: string }
    if (!r.ok || !body.hash) throw new Error(body.error ?? `The relayer answered ${r.status}.`)
    return body.hash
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

  /// Hands the relayer a request to send at a random moment within `within`
  /// seconds, so that the time of the payout says nothing about when its
  /// holder was at the keyboard. The relayer checks the request now and again
  /// when it sends; `held` tells what became of it.
  async sendLater(req: RelayRequest, within: number): Promise<{ id: string; by: number }> {
    const r = await fetch(`${this.base}/relay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...req, within }) })
    const body = (await r.json().catch(() => ({}))) as { held?: string; by?: number; error?: string }
    if (!r.ok || !body.held || typeof body.by !== 'number') throw new Error(body.error ?? `The relayer answered ${r.status}.`)
    return { id: body.held, by: body.by }
  }

  /// Asks the relayer to sign the creation of a sealed launch for `creator`. Only a relayer whose info says it signs launches.
  async launchSignature(req: LaunchRequest): Promise<SignedLaunch> {
    // A launch bound to no roster is asked for without the word, as before rosters, so that a service from before them still answers.
    const { roster, ...plain } = req
    const r = await fetch(`${this.base}/launch-signature`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(roster ? req : plain) })
    const body = (await r.json().catch(() => ({}))) as Partial<SignedLaunch> & { error?: string }
    if (!r.ok || typeof body.createArgs !== 'string' || typeof body.signature !== 'string' || typeof body.signer !== 'string' || typeof body.validUntil !== 'number')
      throw new Error(body.error ?? `The relayer answered ${r.status}.`)
    return { createArgs: body.createArgs, signature: body.signature, signer: body.signer, validUntil: body.validUntil } as SignedLaunch
  }

  async held(id: string): Promise<Held> {
    const r = await fetch(`${this.base}/held?id=${encodeURIComponent(id)}`)
    const body = (await r.json().catch(() => ({}))) as Held & { error?: string }
    if (!r.ok || !body.state) throw new Error(body.error ?? `The relayer answered ${r.status}.`)
    return body
  }
}
