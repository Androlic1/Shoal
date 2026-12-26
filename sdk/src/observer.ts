import { erc20Abi, zeroAddress, type Address, type Hash, type PublicClient } from 'viem'
import { shoalAbi } from './abi.js'
import { partOpensAt, readPayoutEvents, readRound, type Round } from './round.js'

/// What someone who only watches the chain can work out about a round: who
/// paid, where payouts went, and every way known to us of joining the two.
/// Nothing here uses a ticket key. It is the attacker's side of the privacy
/// claim, run against a real round.

export type Clue =
  /// The payout went to a wallet that itself bought tickets in the round.
  | { kind: 'paid-to-a-payer'; wallet: Address }
  /// The claim was sent, and its gas paid, by a wallet that bought tickets.
  | { kind: 'sent-by-a-payer'; wallet: Address }
  /// The receiving address and a paying wallet later moved the round's token between them.
  | { kind: 'token-moved'; wallet: Address; tx: Hash }
  /// What the receiving address took needs more tickets than some paying wallets hold.
  | { kind: 'several-tickets'; tickets: number; walletsThatFit: number }
  /// Sent without a relayer, by an address that is not a paying wallet: that sender is a lead of its own.
  | { kind: 'own-sender'; sender: Address }
  | { kind: 'first-payout' }
  | { kind: 'soon-after-the-buy'; seconds: number; held?: true }
  /// Other payouts of the round came within two minutes of this one: one sitting, or one sender working through a list.
  | { kind: 'in-a-burst'; others: number }
  /// The relayer is no bystander: it opened the round, or bought tickets in it, so it may know more than the chain shows.
  | { kind: 'relayer-took-part'; as: 'opener' | 'payer' }
  /// The address was not new when it was paid: it had sent transactions, or held coin that somebody sent it. `funder` is who sent that first coin, when a plain transfer shows it.
  | { kind: 'used-before'; sent: number; funder: Address | null }
  /// Its first coin came from the address that also first funded these paying wallets. `busy` when that address
  /// has sent so much that it is taken for an exchange or a faucet, which funds strangers: then it ties nothing.
  | { kind: 'shares-a-funder'; funder: Address; wallets: Address[]; busy?: true }
  /// How the claim was sent sets it apart: few of the round's claims went through this relayer (or were sent
  /// directly), or few carried (or went without) a gift of coin. `claims` share both choices, of `of` in all.
  | { kind: 'rare-choice'; relayer: Address | null; gift: boolean; relayerClaims: number; giftClaims: number; claims: number; of: number }
  /// Its claim carried a fee and a gift that few claims of its kind carry, and `others` other receiving addresses
  /// were paid with exactly the same two amounts. A relayer that prices its fee by the moment gives the claims
  /// asked for in one sitting the same amounts, and other amounts to a holder who asks later. `claims` carry
  /// them, of `of` in the round.
  | { kind: 'same-amounts'; fee: string; gift: string; others: number; claims: number; of: number }
  /// The same address was paid in other rounds too. Its owner paid in every one of them: `walletsInAll` paying wallets did.
  | { kind: 'paid-in-other-rounds'; rounds: string[]; walletsInAll: number }
  /// The address itself bought tickets in other rounds: it is a known wallet, not a new address.
  | { kind: 'bought-in-other-rounds'; rounds: string[] }
  /// It and other receiving addresses of the round sent the token to one and the same address: one owner, or one buyer of all of them.
  | { kind: 'same-destination'; to: Address; others: number }
  /// It sent the token to an address that passed the token on to a paying wallet.
  | { kind: 'token-moved-through'; wallet: Address; via: Address }

export type Receiver = {
  address: Address
  /// The fewest tickets that explain what the address was paid. In a round
  /// that pays in one part this is the number of claims; where shares come in
  /// parts, claims of different parts may be one ticket's, and only claims of
  /// the same part must be different tickets.
  tickets: number
  /// How many claims paid this address.
  claims: number
  /// The paying wallet the chain itself ties this address to, if any.
  linkedTo: Address | null
  clues: Clue[]
  /// How long after the sale closed its first payout came, in seconds; an observer reads timing whether or not it is called a clue.
  secondsAfterClose: number | null
  /// Without a link: the observer's best guess and how often such a guess is right.
  guess: { wallet: Address; chance: number } | null
  /// The same guess counted by owner group: `group` is an index into the observation's groups.
  guessByGroup: { group: number; chance: number } | null
  /// Whether the address has done anything: sent a transaction, or moved the round's token out.
  acted: boolean
  sent: number
  movedToken: boolean
  /// Tied to a paying wallet; not tied although it has acted; or not tied and inert, which tests nothing.
  status: 'tied' | 'acted' | 'inert'
}

/// Who an address is in the round, when it is somebody.
export type Party = 'payer' | 'opener' | 'runner' | 'relayer'

/// Where a paying wallet's first coin came from.
export type Funding =
  /// A plain transfer shows the sender. `busy` when that sender is no owner: it has sent very many transactions, as an
  /// exchange or a faucet has, or it is a contract. `role` when the sender is somebody in this round.
  | { state: 'found'; funder: Address; block: bigint; role: Party | null; busy: { sent: number; contract: boolean } | null }
  /// The block is known, and no plain transfer in it shows who sent the coin: it came from inside a contract call.
  | { state: 'hidden'; block: bigint }
  /// Not read: the node does not serve old state, or the wallet was past the number looked up.
  | { state: 'unknown' }

export type Payer = { wallet: Address; tickets: number; funding: Funding; group: number }

/// Paying wallets that first funding says have one owner: the same first funder, or one funded another.
/// A wallet nothing ties to another is a group of its own.
export type OwnerGroup = {
  wallets: Address[]
  tickets: number
  /// The one address that funded the group, if there is exactly one; all of them in `funders`.
  funder: Address | null
  funders: { address: Address; role: Party | null }[]
  /// Set when a funder is somebody in the round: its opener, its runner, a relayer that sent claims, or a paying wallet.
  role: Party | null
}

export type Splits = {
  claims: number
  /// `relayer` null: sent directly, without a relayer.
  byRelayer: { relayer: Address | null; claims: number }[]
  byGift: { gift: boolean; claims: number }[]
  /// Every pair of fee and gift the round's relayed claims carry, with how many carry it, the most common first.
  /// One pair for each part and choice of gift is what a relayer with a fixed quote leaves; more than that says
  /// the amounts followed something that moved.
  byAmounts: { relayer: Address; fee: string; gift: string; claims: number }[]
}

export type Summary = {
  tied: number
  /// Receiving addresses that have acted since and are tied to nothing: the ones that test the round.
  acted: number
  /// Receiving addresses that are not tied and have done nothing: nothing to test.
  inert: number
  groups: string
  /// Paying wallets whose first coin came from somebody in the round, in words.
  relations: string[]
  receivers: string
  headline: string
}

export type Observation = {
  /// 2: payers carry their first funding and group; groups, splits, summary and the guess by group were added.
  /// 3: the splits list the fees and gifts the claims carry, and claims with the same rare amounts are a lead.
  version: 3
  round: Round
  payers: Payer[]
  groups: OwnerGroup[]
  receivers: Receiver[]
  paidOut: number
  linked: number
  /// The best chance an observer has for any receiver the chain does not tie to a wallet; null if there is none.
  bestGuess: number | null
  /// The same, when the guess is for an owner group and not for one wallet.
  bestGuessByGroup: number | null
  splits: Splits
  summary: Summary
  /// What was not looked at, in words.
  notChecked: string[]
  /// For a round that pays shares in parts: what that means for an observer, in words. Null otherwise.
  parts: string | null
}

export type ObserveOptions = {
  /// Called as the work goes on, for a page that shows it.
  onProgress?: (p: { step: string; done: number; of: number }) => void
  /// A block before which the contract did not exist, if known: saves the search for it, which needs old state.
  since?: bigint
  /// A funder that has sent more transactions than this is taken for shared infrastructure, not an owner.
  busyAfter?: number
  /// The first funding of at most this many paying wallets is looked up, largest first.
  fundingLimit?: number
  /// How many addresses are searched through old state at once; 10 if left out.
  concurrency?: number
}

/// More transactions sent than this, and a funder is an exchange, a faucet or a service: it funds strangers.
export const BUSY_FUNDER_SENT = 1000

const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase()
const low = (a: Address) => a.toLowerCase()

/// Runs jobs a few at a time: a public node answers a handful of requests at once, not hundreds.
async function pooled<T, R>(items: T[], size: number, job: (item: T) => Promise<R>, tick?: (done: number) => void): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  let done = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      out[i] = await job(items[i]!)
      tick?.(++done)
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker))
  return out
}

type First = { block: bigint; funder: Address | null; exact: boolean; sentBefore: number }

/// The first block in which an address held coin or had sent a transaction, and who sent it that coin if a plain
/// transfer shows it. Null if the address was untouched at `before`. `exact` is false when the node would not serve
/// the old state the search needs: the address is then old, and who funded it stays unknown.
async function firstFunding(client: PublicClient, who: Address, before: bigint): Promise<First | null> {
  if (before < 1n) return null
  const coin = (b: bigint) => client.getBalance({ address: who, blockNumber: b })
  const sent = (b: bigint) => client.getTransactionCount({ address: who, blockNumber: b })
  const [coin0, sentBefore] = await Promise.all([coin(before), sent(before)])
  if (coin0 === 0n && sentBefore === 0) return null
  // Steps back in strides that grow fourfold to a block where `has` is false, then closes in on the first block where
  // it is true: about three requests for every two binary digits of the distance, one after another.
  const search = async (has: (b: bigint) => Promise<boolean>): Promise<bigint> => {
    let hi = before
    let lo = before
    for (let stride = 1n; lo === hi; stride *= 4n) {
      const at = before > stride ? before - stride : 0n
      if (await has(at)) {
        hi = at
        lo = at
        if (at === 0n) return 0n
      } else lo = at
    }
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n
      if (await has(mid)) hi = mid
      else lo = mid
    }
    return hi
  }
  let block: bigint
  try {
    // By coin alone first, which is one request a step. That is the first block only if the address had sent
    // nothing before it: an address that has sent nothing cannot have lost coin. Otherwise both are asked.
    const byCoin = coin0 > 0n ? await search(async (b) => (await coin(b)) > 0n) : null
    block = byCoin !== null && (byCoin === 0n || (await sent(byCoin - 1n)) === 0) ? byCoin : await search(async (b) => (await coin(b)) > 0n || (await sent(b)) > 0)
  } catch {
    return { block: before, funder: null, exact: false, sentBefore }
  }
  if (block === 0n) return { block, funder: null, exact: true, sentBefore }
  const txs = (await client.getBlock({ blockNumber: block, includeTransactions: true })).transactions
  const tx = txs.find((t) => t.to && same(t.to, who) && t.value > 0n)
  return { block, funder: tx?.from ?? null, exact: true, sentBefore }
}

// A refund goes back to the wallet that paid, which the Ticket event already names: it joins nothing new and is left out.
const historyEvents = shoalAbi.filter((x) => x.type === 'event' && (x.name === 'Ticket' || x.name === 'Claimed'))
type History = {
  /// Paying wallets of every round, by round.
  payers: Map<string, Map<string, Address>>
  /// The rounds each address was paid in, and the rounds each address bought tickets in.
  paid: Map<string, Set<string>>
  bought: Map<string, Set<string>>
  /// The block of each wallet's first ticket, by round.
  firstTicket: Map<string, Map<string, bigint>>
  /// False if the search stopped before the contract's first block.
  whole: boolean
}

/// Every ticket and every payout of every round of this contract, from its public events.
async function readHistory(client: PublicClient, shoal: Address, since?: bigint, chunk = 5000n, most = 600): Promise<History> {
  const h: History = { payers: new Map(), paid: new Map(), bought: new Map(), firstTicket: new Map(), whole: true }
  const latest = await client.getBlockNumber()
  // Where the contract begins, if the node serves old state; otherwise the search goes back as far as it is allowed to.
  let floor = latest
  if (since !== undefined) floor = since < latest ? since : latest
  else
    try {
      let lo = latest
      for (let stride = 1n; lo === floor; stride *= 2n) {
        const at = latest > stride ? latest - stride : 0n
        if (await client.getCode({ address: shoal, blockNumber: at })) {
          floor = at
          lo = at
          if (at === 0n) break
        } else lo = at
      }
      while (floor - lo > 1n) {
        const mid = (lo + floor) / 2n
        if (await client.getCode({ address: shoal, blockNumber: mid })) floor = mid
        else lo = mid
      }
    } catch {
      // The node keeps only recent state: the search below starts where its state ends, and says so.
      h.whole = false
    }
  const ranges: [bigint, bigint][] = []
  for (let to = latest; to >= floor && ranges.length < most; to -= chunk) {
    const from = to >= chunk ? to - chunk + 1n : 0n
    ranges.push([from < floor ? floor : from, to])
    if (from === 0n) break
  }
  const last = ranges[ranges.length - 1]
  if (last && last[0] > floor) h.whole = false
  const pages = await pooled(ranges, 8, ([fromBlock, toBlock]) => client.getContractEvents({ address: shoal, abi: historyEvents, fromBlock, toBlock }))
  const put = (m: Map<string, Set<string>>, who: Address, round: string) => m.set(low(who), (m.get(low(who)) ?? new Set()).add(round))
  for (const log of pages.flat()) {
    const l = log as unknown as { eventName: string; blockNumber: bigint; args: { id?: bigint; buyer?: Address; to?: Address } }
    if (l.args.id === undefined) continue
    const round = l.args.id.toString()
    if (l.eventName === 'Ticket' && l.args.buyer) {
      h.payers.set(round, (h.payers.get(round) ?? new Map()).set(low(l.args.buyer), l.args.buyer))
      put(h.bought, l.args.buyer, round)
      const firsts = h.firstTicket.get(round) ?? new Map<string, bigint>()
      const seen = firsts.get(low(l.args.buyer))
      if (seen === undefined || l.blockNumber < seen) firsts.set(low(l.args.buyer), l.blockNumber)
      h.firstTicket.set(round, firsts)
    } else if (l.args.to) put(h.paid, l.args.to, round)
  }
  return h
}
/// n choose m, as a number; enough for comparing chances.
function choose(n: number, m: number): number {
  if (m > n) return 0
  let c = 1
  for (let i = 0; i < m; i++) c = (c * (n - i)) / (i + 1)
  return c
}

/// Owner groups from first funding. Two paying wallets are one owner when one first funded the other, or when the
/// same address first funded both and that address is not busy: a busy funder (an exchange, a faucet) funds
/// strangers and joins nobody. A wallet whose funding is hidden or unknown stays alone; nothing is guessed.
/// Largest group first.
export function ownerGroups(payers: { wallet: Address; tickets: number; funding: Funding }[]): OwnerGroup[] {
  const parent = payers.map((_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!
    return i
  }
  const at = new Map(payers.map((p, i) => [low(p.wallet), i]))
  const firstOf = new Map<string, number>()
  payers.forEach((p, i) => {
    const f = p.funding
    if (f.state !== 'found') return
    const other = at.get(low(f.funder))
    if (other !== undefined) {
      // One paying wallet funded another: one owner, however much the funder has sent.
      parent[find(i)] = find(other)
      return
    }
    if (f.busy) return
    const first = firstOf.get(low(f.funder))
    if (first === undefined) firstOf.set(low(f.funder), i)
    else parent[find(i)] = find(first)
  })
  const groups = new Map<number, OwnerGroup>()
  const rank: Party[] = ['opener', 'runner', 'relayer', 'payer']
  payers.forEach((p, i) => {
    const g = groups.get(find(i)) ?? { wallets: [], tickets: 0, funder: null, funders: [], role: null }
    g.wallets.push(p.wallet)
    g.tickets += p.tickets
    const f = p.funding
    if (f.state === 'found' && (!f.busy || at.has(low(f.funder)))) {
      if (!g.funders.some((x) => same(x.address, f.funder))) g.funders.push({ address: f.funder, role: f.role })
      if (f.role && (g.role === null || rank.indexOf(f.role) < rank.indexOf(g.role))) g.role = f.role
    }
    groups.set(find(i), g)
  })
  const out = [...groups.values()]
  for (const g of out) g.funder = g.funders.length === 1 ? g.funders[0]!.address : null
  return out.sort((a, b) => b.tickets - a.tickets || b.wallets.length - a.wallets.length)
}

/// The observer's best guess for a receiving address that took `tickets` tickets, by wallet and by owner group.
/// `left` is each wallet's tickets not yet tied to it; a wallet with `out` set is ruled out by something else.
/// All of an address's tickets belong to one wallet or to several; the single-owner reading is the sharpest.
export function guessOf(
  payers: { wallet: Address; left: number; group: number; out?: boolean }[],
  tickets: number,
): { wallet: { wallet: Address; chance: number } | null; group: { group: number; chance: number } | null; walletsThatFit: number } {
  const weights = payers.map((p) => ({ wallet: p.wallet, w: p.out ? 0 : choose(p.left, tickets) }))
  const total = weights.reduce((s, x) => s + x.w, 0)
  const top = weights.reduce<{ wallet: Address; w: number } | null>((a, b) => (a === null || b.w > a.w ? b : a), null)
  const perGroup = new Map<number, number>()
  for (const p of payers) if (!p.out) perGroup.set(p.group, (perGroup.get(p.group) ?? 0) + p.left)
  const groupWeights = [...perGroup.entries()].map(([group, left]) => ({ group, w: choose(left, tickets) }))
  const groupTotal = groupWeights.reduce((s, x) => s + x.w, 0)
  const topGroup = groupWeights.reduce<{ group: number; w: number } | null>((a, b) => (a === null || b.w > a.w ? b : a), null)
  return {
    wallet: total > 0 && top ? { wallet: top.wallet, chance: top.w / total } : null,
    group: groupTotal > 0 && topGroup ? { group: topGroup.group, chance: topGroup.w / groupTotal } : null,
    walletsThatFit: weights.filter((x) => x.w > 0).length,
  }
}

/// How the round's claims divide by relayer and by gift, and for each claim, in order, the lead it gives if its
/// choices are shared by fewer than a third of the claims. `relayer` is the zero address for a claim sent directly.
export function claimSplits(claims: { relayer: Address; gift: boolean }[]): {
  splits: Omit<Splits, 'byAmounts'>
  rare: (Extract<Clue, { kind: 'rare-choice' }> | null)[]
} {
  const of = claims.length
  const relayers = new Map<string, { relayer: Address | null; claims: number }>()
  const gifts = new Map<boolean, number>()
  const both = new Map<string, number>()
  for (const c of claims) {
    const r = relayers.get(low(c.relayer)) ?? { relayer: c.relayer === zeroAddress ? null : c.relayer, claims: 0 }
    r.claims++
    relayers.set(low(c.relayer), r)
    gifts.set(c.gift, (gifts.get(c.gift) ?? 0) + 1)
    both.set(`${low(c.relayer)}:${c.gift}`, (both.get(`${low(c.relayer)}:${c.gift}`) ?? 0) + 1)
  }
  const splits = {
    claims: of,
    byRelayer: [...relayers.values()].sort((a, b) => b.claims - a.claims),
    byGift: [...gifts.entries()].map(([gift, n]) => ({ gift, claims: n })).sort((a, b) => b.claims - a.claims),
  }
  const rare = claims.map((c) => {
    const n = both.get(`${low(c.relayer)}:${c.gift}`)!
    if (n * 3 >= of) return null
    return {
      kind: 'rare-choice' as const,
      relayer: c.relayer === zeroAddress ? null : c.relayer,
      gift: c.gift,
      relayerClaims: relayers.get(low(c.relayer))!.claims,
      giftClaims: gifts.get(c.gift)!,
      claims: n,
      of,
    }
  })
  return { splits, rare }
}

/// The fees and gifts the round's relayed claims carry, and for each claim, in order, the lead it gives when
/// its two amounts are rare and another receiving address was paid with exactly the same.
///
/// Claims are compared within their kind: one relayer, one part, with or without a gift. A relayer whose quote
/// is fixed gives every claim of a kind the same amounts, and then nothing here is rare. Amounts are rare when
/// fewer than a third of the claims of their kind carry them. Claims with the same rare amounts, in the same
/// part or in different parts, were most likely asked for at one moment: one holder's, or a few holders'.
export function amountLeads(claims: { relayer: Address; part: number; fee: bigint; gift: bigint; to: Address }[]): {
  byAmounts: Splits['byAmounts']
  leads: (Extract<Clue, { kind: 'same-amounts' }> | null)[]
} {
  const relayed = claims.filter((c) => c.relayer !== zeroAddress)
  const pair = (c: { relayer: Address; fee: bigint; gift: bigint }) => `${low(c.relayer)}:${c.fee}:${c.gift}`
  const kind = (c: { relayer: Address; part: number; gift: bigint }) => `${low(c.relayer)}:${c.part}:${c.gift > 0n}`
  const pairs = new Map<string, { relayer: Address; fee: string; gift: string; claims: number }>()
  const inKind = new Map<string, number>()
  const inKindWithPair = new Map<string, number>()
  for (const c of relayed) {
    const e = pairs.get(pair(c)) ?? { relayer: c.relayer, fee: c.fee.toString(), gift: c.gift.toString(), claims: 0 }
    e.claims++
    pairs.set(pair(c), e)
    inKind.set(kind(c), (inKind.get(kind(c)) ?? 0) + 1)
    inKindWithPair.set(`${kind(c)}|${pair(c)}`, (inKindWithPair.get(`${kind(c)}|${pair(c)}`) ?? 0) + 1)
  }
  const rare = (c: (typeof claims)[number]) => c.relayer !== zeroAddress && inKindWithPair.get(`${kind(c)}|${pair(c)}`)! * 3 < inKind.get(kind(c))!
  // The receiving addresses paid with each rare pair, over all parts.
  const paidWith = new Map<string, Set<string>>()
  const rareClaims = new Map<string, number>()
  for (const c of claims) {
    if (!rare(c)) continue
    paidWith.set(pair(c), (paidWith.get(pair(c)) ?? new Set()).add(low(c.to)))
    rareClaims.set(pair(c), (rareClaims.get(pair(c)) ?? 0) + 1)
  }
  const leads = claims.map((c) => {
    if (!rare(c)) return null
    const others = paidWith.get(pair(c))!.size - 1
    if (others < 1) return null
    return { kind: 'same-amounts' as const, fee: c.fee.toString(), gift: c.gift.toString(), others, claims: rareClaims.get(pair(c))!, of: claims.length }
  })
  return { byAmounts: [...pairs.values()].sort((a, b) => b.claims - a.claims), leads }
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/// The observation in a few plain sentences. "Not tied" is evidence only for an address that has acted.
export function summarize(o: { payers: Payer[]; groups: OwnerGroup[]; receivers: Pick<Receiver, 'status'>[] }): Summary {
  const wallets = o.payers.length
  const tickets = o.payers.reduce((s, p) => s + p.tickets, 0)
  const largest = o.groups[0]
  let groups =
    wallets === 0
      ? 'Nobody has paid into this round.'
      : wallets === 1
        ? '1 paying wallet: there is no crowd to hide in.'
        : o.groups.length === 1
          ? `${wallets} paying wallets, 1 owner group by first funding: between owners this round hides nothing.`
          : o.groups.length === wallets
            ? `${wallets} paying wallets, no two tied by first funding.`
            : `${wallets} paying wallets in ${o.groups.length} owner groups by first funding; the largest holds ${largest!.tickets} of ${tickets} tickets.`
  const unread = o.payers.filter((p) => p.funding.state !== 'found').length
  const busy = o.payers.filter((p) => p.funding.state === 'found' && p.funding.busy).length
  if (wallets > 1 && unread > 0) groups += ` The first funding of ${unread} could not be read; nothing is assumed about them.`
  if (wallets > 1 && busy > 0) groups += ` ${busy} ${busy === 1 ? 'was' : 'were'} funded by a busy address, not grouped.`
  const who: Record<Party, string> = {
    opener: "the round's opener",
    runner: "the round's runner",
    relayer: 'a relayer that sent claims of the round',
    payer: 'another paying wallet',
  }
  const relations: string[] = []
  for (const role of ['opener', 'runner', 'relayer', 'payer'] as Party[]) {
    const n = o.payers.filter((p) => p.funding.state === 'found' && p.funding.role === role).length
    if (n > 0) relations.push(`${count(n, 'paying wallet')} got ${n === 1 ? 'its' : 'their'} first coin from ${who[role]}.`)
  }
  const tied = o.receivers.filter((r) => r.status === 'tied').length
  const acted = o.receivers.filter((r) => r.status === 'acted').length
  const inert = o.receivers.filter((r) => r.status === 'inert').length
  const all = o.receivers.length
  const receivers =
    all === 0
      ? 'No ticket has been claimed yet.'
      : `${count(all, 'receiving address', 'receiving addresses')}: ${tied} tied to a paying wallet; ${acted} ${acted === 1 ? 'has' : 'have'} acted since and ${acted === 1 ? 'is' : 'are'} not tied; ${inert} ${inert === 1 ? 'has' : 'have'} done nothing yet: nothing to test.`
  const one = wallets > 1 && o.groups.length === 1 ? ' All paying wallets are one owner group, so between owners there is nothing left to hide.' : ''
  const headline =
    all === 0
      ? 'Nothing has been paid out, so there is nothing to join.'
      : tied === all
        ? 'Every receiving address is tied to a paying wallet.'
        : acted === 0
          ? `None of the ${count(inert, 'receiving address', 'receiving addresses')} that ${inert === 1 ? 'is' : 'are'} not tied has done anything since it was paid: there is nothing to test yet, and "not tied" is no evidence.${one}`
          : `${count(acted, 'receiving address', 'receiving addresses')} ${acted === 1 ? 'has' : 'have'} acted since being paid and nothing ties ${acted === 1 ? 'it' : 'them'} to a wallet${inert > 0 ? `; ${inert} more ${inert === 1 ? 'has' : 'have'} done nothing yet` : ''}.${one}`
  return { tied, acted, inert, groups, relations, receivers, headline }
}

export async function observe(client: PublicClient, shoal: Address, id: bigint, options: ObserveOptions = {}): Promise<Observation> {
  const busyAfter = options.busyAfter ?? BUSY_FUNDER_SENT
  const fundingLimit = options.fundingLimit ?? 60
  const atOnce = Math.max(1, options.concurrency ?? 10)
  const STEPS = 6
  const progress = (n: number, step: string) => options.onProgress?.({ step, done: n, of: STEPS })
  progress(0, 'Reading who paid')
  const round = await readRound(client, shoal, id)
  if (round.state === 'None') throw new Error(`There is no round ${id}.`)

  // Who paid for which ticket is public.
  const counts = new Map<string, { wallet: Address; tickets: number }>()
  for (let from = 0; from < round.tickets; from += 100) {
    const part = await Promise.all(
      Array.from({ length: Math.min(100, round.tickets - from) }, (_, k) =>
        client.readContract({ address: shoal, abi: shoalAbi, functionName: 'payerOf', args: [id, BigInt(from + k)] }),
      ),
    )
    for (const wallet of part) {
      const e = counts.get(wallet.toLowerCase()) ?? { wallet, tickets: 0 }
      e.tickets++
      counts.set(wallet.toLowerCase(), e)
    }
  }
  const paid = [...counts.values()].sort((a, b) => b.tickets - a.tickets)
  const isPayer = (a: Address) => counts.get(a.toLowerCase())?.wallet ?? null
  const latest = await client.getBlockNumber()

  // Every payout, with who sent it and when.
  progress(1, 'Reading every payout')
  const events = await readPayoutEvents(client, shoal, round)
  const times = new Map<bigint, Promise<bigint>>()
  const timeOf = (block: bigint) => {
    const hit = times.get(block) ?? client.getBlock({ blockNumber: block }).then((b) => b.timestamp)
    times.set(block, hit)
    return hit
  }
  const detail = await pooled(events, 12, async (e) => {
    const [tx, time] = await Promise.all([client.getTransaction({ hash: e.tx }), timeOf(e.block)])
    return { ...e, sender: tx.from, time }
  })
  detail.sort((a, b) => (a.block === b.block ? 0 : a.block < b.block ? -1 : 1))
  const firstBlock = detail[0]?.block

  // How the claims divide by the choices their senders made.
  const { splits: choices, rare } = claimSplits(detail.map((p) => ({ relayer: p.relayer, gift: p.gift > 0n })))
  // And by the amounts they carry: equal fees and gifts that few claims share.
  const { byAmounts, leads: sameAmounts } = amountLeads(detail)
  const splits: Splits = { ...choices, byAmounts }

  const byReceiver = new Map<string, Receiver>()
  // Receiving address => part => claims of that part paid to it.
  const perPart = new Map<string, Map<number, number>>()
  for (const [n, p] of detail.entries()) {
    const r: Receiver = byReceiver.get(p.to.toLowerCase()) ?? {
      address: p.to,
      tickets: 0,
      claims: 0,
      linkedTo: null,
      clues: [],
      secondsAfterClose: null,
      guess: null,
      guessByGroup: null,
      acted: false,
      sent: 0,
      movedToken: false,
      status: 'inert',
    }
    r.claims++
    const ofPart = (perPart.get(p.to.toLowerCase()) ?? perPart.set(p.to.toLowerCase(), new Map()).get(p.to.toLowerCase())!) as Map<number, number>
    ofPart.set(p.part, (ofPart.get(p.part) ?? 0) + 1)
    r.tickets = Math.max(...ofPart.values())
    const add = (c: Clue) => {
      if (!r.clues.some((x) => JSON.stringify(x) === JSON.stringify(c))) r.clues.push(c)
    }
    const self = isPayer(p.to)
    if (self) {
      add({ kind: 'paid-to-a-payer', wallet: self })
      r.linkedTo = self
    }
    const sender = isPayer(p.sender)
    if (sender && !same(p.sender, p.relayer)) {
      add({ kind: 'sent-by-a-payer', wallet: sender })
      r.linkedTo ??= sender
    } else if (p.relayer === zeroAddress && !sender) {
      add({ kind: 'own-sender', sender: p.sender })
    }
    if (p.relayer !== zeroAddress) {
      if (same(p.relayer, round.creator)) add({ kind: 'relayer-took-part', as: 'opener' })
      else if (isPayer(p.relayer)) add({ kind: 'relayer-took-part', as: 'payer' })
    }
    const near = detail.filter((q) => q !== p && !same(q.to, p.to) && (q.time > p.time ? q.time - p.time : p.time - q.time) <= 120n).length
    if (near > 0 && !r.clues.some((c) => c.kind === 'in-a-burst')) add({ kind: 'in-a-burst', others: near })
    if (r.secondsAfterClose === null && p.time >= round.commitEnd) r.secondsAfterClose = Number(p.time - round.commitEnd)
    if (p.block === firstBlock) add({ kind: 'first-payout' })
    // A share that is kept back has no claim near the buy: what stands out there is a claim in the first hour
    // after it could be made. That holds for a round with a claim delay and for every later part of a share.
    if (round.bought && (round.claimDelay > 0 || p.part > 0)) {
      const openedAt = partOpensAt(round, p.part)
      if (p.time - openedAt < 3600n) add({ kind: 'soon-after-the-buy', seconds: Number(p.time - openedAt), held: true })
    } else if (round.bought && p.time >= round.commitEnd && p.time - round.commitEnd < 3600n) add({ kind: 'soon-after-the-buy', seconds: Number(p.time - round.commitEnd) })
    const odd = rare[n]
    if (odd) add(odd)
    const amounts = sameAmounts[n]
    if (amounts) add(amounts)
    byReceiver.set(p.to.toLowerCase(), r)
  }
  const receivers = [...byReceiver.values()]

  // Did a receiving address and a paying wallet move the round's token between them afterwards?
  progress(2, 'Following the token')
  const notChecked = ['Coin that reached a receiving address from inside another contract call: that needs a tracing node.']
  if (round.bought && receivers.length > 0 && firstBlock !== undefined) {
    try {
      const span = 5000n
      const limit = 40
      const transfer = erc20Abi.filter((x) => x.type === 'event' && x.name === 'Transfer')
      const ours = receivers.map((r) => r.address)
      const theirs = paid.map((p) => p.wallet)
      const sentOn = new Map<string, Map<string, Address>>()
      const ranges: [bigint, bigint][] = []
      for (let from = firstBlock, looked = 0; from <= latest && looked < limit; from += span, looked++) ranges.push([from, from + span - 1n > latest ? latest : from + span - 1n])
      const pages = await pooled(ranges, 4, ([from, to]) =>
        Promise.all([
          client.getContractEvents({ address: round.token, abi: transfer, eventName: 'Transfer', args: { from: ours }, fromBlock: from, toBlock: to }),
          client.getContractEvents({ address: round.token, abi: transfer, eventName: 'Transfer', args: { from: theirs, to: ours }, fromBlock: from, toBlock: to }),
        ]),
      )
      for (const log of pages.flat(2)) {
        const a = (log as unknown as { args: { from: Address; to: Address } }).args
        const from = byReceiver.get(low(a.from))
        if (from) from.movedToken = true
        const mine = from ?? byReceiver.get(a.to.toLowerCase())
        const wallet = isPayer(a.from) ?? isPayer(a.to)
        if (!mine || !log.transactionHash) continue
        if (!wallet) {
          // Sent on to an address that is neither a paying wallet nor a receiving address of the round: remembered, and looked at below.
          if (byReceiver.has(low(a.from)) && !byReceiver.has(low(a.to)) && !same(a.to, shoal)) sentOn.set(low(a.to), (sentOn.get(low(a.to)) ?? new Map()).set(low(a.from), a.to))
          continue
        }
        if (!mine.clues.some((c) => c.kind === 'token-moved' && same(c.wallet, wallet))) mine.clues.push({ kind: 'token-moved', wallet, tx: log.transactionHash })
        mine.linkedTo ??= wallet
      }
      // Where the token went next. A contract (OpenFour's Core, a pool) takes it from everybody and says nothing; an ordinary address does.
      const stops = (await pooled([...sentOn.keys()] as Address[], 8, async (x) => ((await client.getCode({ address: x })) ? null : x))).filter((x): x is Address => x !== null)
      for (const x of stops) {
        const from = [...sentOn.get(x)!.keys()]
        if (from.length < 2) continue
        for (const r of from) byReceiver.get(r)!.clues.push({ kind: 'same-destination', to: sentOn.get(x)!.get(r)!, others: from.length - 1 })
      }
      if (stops.length > 0) {
        const onward = await pooled(ranges, 6, ([fromBlock, toBlock]) =>
          client.getContractEvents({ address: round.token, abi: transfer, eventName: 'Transfer', args: { from: stops, to: theirs }, fromBlock, toBlock }),
        )
        for (const log of onward.flat()) {
          const a = (log as unknown as { args: { from: Address; to: Address } }).args
          const wallet = isPayer(a.to)
          if (!wallet) continue
          for (const r of sentOn.get(low(a.from))?.keys() ?? []) {
            const mine = byReceiver.get(r)!
            if (!mine.clues.some((c) => c.kind === 'token-moved-through' && same(c.wallet, wallet))) mine.clues.push({ kind: 'token-moved-through', wallet, via: a.from })
            mine.linkedTo ??= wallet
          }
        }
      }
      if (firstBlock + span * BigInt(limit) <= latest)
        notChecked.push(`Token transfers between receiving addresses and paying wallets later than ${limit * Number(span)} blocks after the first payout.`)
    } catch {
      notChecked.push(
        "Token transfers between receiving addresses and paying wallets, and whether a receiving address moved the token on: the node did not serve the token's events.",
      )
    }
  }

  // Has a receiving address done anything? One that has not gives an observer nothing to work with yet.
  const sentNow = await pooled(receivers, 12, (r) => client.getTransactionCount({ address: r.address }))
  receivers.forEach((r, i) => {
    r.sent = sentNow[i]!
    r.acted = r.sent > 0 || r.movedToken
  })

  // The same address in other rounds of this contract. Its owner paid in each of them, so only wallets that paid in all of them are left.
  // Read before the funding search: the events also say in which block each wallet first bought, which is where that search starts.
  progress(3, "Reading the contract's other rounds")
  const only = new Map<string, Set<string>>()
  let firstTicket = new Map<string, bigint>()
  try {
    const h = await readHistory(client, shoal, options.since)
    const here = id.toString()
    firstTicket = h.firstTicket.get(here) ?? firstTicket
    for (const r of receivers) {
      const elsewhere = [...(h.paid.get(low(r.address)) ?? [])].filter((x) => x !== here)
      const boughtIn = [...(h.bought.get(low(r.address)) ?? [])].filter((x) => x !== here)
      if (boughtIn.length > 0) r.clues.push({ kind: 'bought-in-other-rounds', rounds: boughtIn })
      if (elsewhere.length === 0) continue
      const inAll = paid.map((p) => p.wallet).filter((w) => elsewhere.every((x) => h.payers.get(x)?.has(low(w))))
      r.clues.push({ kind: 'paid-in-other-rounds', rounds: elsewhere, walletsInAll: inAll.length })
      if (inAll.length === 1) r.linkedTo ??= inAll[0]!
      else if (inAll.length > 1) only.set(low(r.address), new Set(inAll.map(low)))
    }
    if (!h.whole) notChecked.push("The contract's oldest rounds: the search for the same address in other rounds stopped before the contract's first block.")
  } catch {
    notChecked.push('The same address in other rounds of this contract: the node did not serve the events.')
  }

  // Addresses are not people. Where did each paying wallet's first coin come from?
  const relayers = new Set(detail.filter((p) => p.relayer !== zeroAddress).map((p) => low(p.relayer)))
  const roleOf = (a: Address): Party | null =>
    isPayer(a) ? 'payer' : same(a, round.creator) ? 'opener' : round.runner && same(a, round.runner) ? 'runner' : relayers.has(low(a)) ? 'relayer' : null
  const fundings = new Map<string, Funding>()
  const looked = paid.slice(0, fundingLimit)
  let stale = 0
  const firsts = await pooled(
    looked,
    atOnce,
    async (p) => {
      // The search starts at the wallet's first ticket: it had coin by then. Without that block, at the first payout, or now.
      const from = firstTicket.get(low(p.wallet)) ?? (firstBlock !== undefined ? firstBlock - 1n : latest)
      try {
        return await firstFunding(client, p.wallet, from)
      } catch {
        return undefined
      }
    },
    (done) => options.onProgress?.({ step: `Finding who funded each paying wallet (${done} of ${looked.length})`, done: 4, of: STEPS }),
  )
  // A funder is an owner only if it is not busy. One look at each funder that is not itself a paying wallet.
  const funders = new Map<string, Address>()
  for (const f of firsts) if (f?.funder && !isPayer(f.funder)) funders.set(low(f.funder), f.funder)
  const business = new Map<string, { sent: number; contract: boolean } | null>()
  const judge = async (funder: Address) => {
    const [sent, code] = await Promise.all([client.getTransactionCount({ address: funder }), client.getCode({ address: funder })])
    // An account that only points at code of its own choosing (0xef0100…) is still one person's wallet.
    const contract = code !== undefined && code !== '0x' && !code.toLowerCase().startsWith('0xef0100')
    business.set(low(funder), sent > busyAfter || contract ? { sent, contract } : null)
  }
  let judged = true
  try {
    await pooled([...funders.values()], 8, judge)
  } catch {
    judged = false
  }
  looked.forEach((p, i) => {
    const f = firsts[i]
    if (!f || !f.exact) {
      stale++
      return
    }
    if (!f.funder) return void fundings.set(low(p.wallet), { state: 'hidden', block: f.block })
    if (!isPayer(f.funder) && !judged) return
    fundings.set(low(p.wallet), {
      state: 'found',
      funder: f.funder,
      block: f.block,
      role: roleOf(f.funder),
      busy: isPayer(f.funder) ? null : (business.get(low(f.funder)) ?? null),
    })
  })
  if (stale > 0)
    notChecked.push(
      `Who first funded ${stale} of the ${paid.length} paying wallets: this node does not serve the old state that needs. Each is counted as an owner of its own; nothing is guessed.`,
    )
  if (!judged) notChecked.push('Whether the addresses that funded paying wallets are busy ones: the node did not answer, so no wallet was grouped by an outside funder.')
  if (paid.length > looked.length)
    notChecked.push(`Who first funded the ${paid.length - looked.length} smallest paying wallets: only the ${looked.length} with the most tickets were looked up.`)
  const hidden = [...fundings.values()].filter((f) => f.state === 'hidden').length
  if (hidden > 0)
    notChecked.push(`Who first funded ${hidden} paying wallet${hidden === 1 ? '' : 's'} whose first coin came from inside a contract call: that needs a tracing node.`)
  const withFunding = paid.map((p) => ({ ...p, funding: fundings.get(low(p.wallet)) ?? ({ state: 'unknown' } as Funding) }))
  const groups = ownerGroups(withFunding)
  const groupAt = new Map<string, number>()
  groups.forEach((g, i) => g.wallets.forEach((w) => groupAt.set(low(w), i)))
  const payers: Payer[] = withFunding.map((p) => ({ ...p, group: groupAt.get(low(p.wallet))! }))

  // Was a receiving address new when it was paid? If not, who gave it its first coin, and did the same address fund a paying wallet?
  progress(5, 'Looking at each receiving address before it was paid')
  const firstPaid = new Map<string, bigint>()
  for (const p of detail) if (!firstPaid.has(low(p.to))) firstPaid.set(low(p.to), p.block)
  // Groups an outside funder points a receiving address at: its owner is in one of them.
  const pointed = new Map<string, Set<number>>()
  try {
    const before = await pooled(receivers, atOnce, async (r) => ({ r, first: await firstFunding(client, r.address, firstPaid.get(low(r.address))! - 1n) }))
    const funded = before.filter((x) => x.first !== null)
    for (const { r, first } of funded) {
      r.clues.push({ kind: 'used-before', sent: first!.sentBefore, funder: first!.funder })
      const payer = first!.funder && isPayer(first!.funder)
      if (payer) r.linkedTo ??= payer
    }
    const outside = funded.filter((x) => x.first!.funder && !isPayer(x.first!.funder))
    const unjudged = outside.map((x) => x.first!.funder!).filter((f) => !business.has(low(f)))
    await pooled([...new Map(unjudged.map((f) => [low(f), f])).values()], 8, judge)
    for (const { r, first } of outside) {
      const funder = first!.funder!
      const wallets = payers.filter((p) => p.funding.state === 'found' && same(p.funding.funder, funder)).map((p) => p.wallet)
      if (wallets.length === 0) continue
      if (business.get(low(funder))) {
        r.clues.push({ kind: 'shares-a-funder', funder, wallets, busy: true })
        continue
      }
      r.clues.push({ kind: 'shares-a-funder', funder, wallets })
      if (wallets.length === 1) r.linkedTo ??= wallets[0]!
      else pointed.set(low(r.address), new Set(wallets.map((w) => groupAt.get(low(w))!)))
    }
    if (before.some((x) => x.first && !x.first.exact))
      notChecked.push('Who first funded a receiving address that was not new when it was paid: this node does not serve the old state that needs.')
  } catch {
    notChecked.push('Whether a receiving address was used or funded before it was paid: this node does not serve old state.')
  }
  // Shares in parts: every part of a ticket is claimed under a mark of its own, and the marks of one ticket's
  // parts have nothing in common. There is no join on the marks; what remains is what any two claims can share.
  const parts =
    round.parts > 1
      ? `Shares of this round are paid in ${round.parts} parts. Each part is claimed under its own mark, and nothing on the chain says which claims are parts of one ticket; two parts are joined only by what joins any two claims: the same receiving address, the same sender, money that later moves between them, or a fee and a gift that few other claims carry. An address is counted with the fewest tickets that explain what it was paid.`
      : null
  notChecked.push(
    'Whether a paying wallet was active on the chain around the time of a payout, and coin sent to a receiving address after it was paid: both need an index of every transaction.',
  )

  // What is left for a guess: tickets not already tied to their wallet.
  progress(6, 'Counting the guess')
  const left = new Map(payers.map((p) => [p.wallet.toLowerCase(), p.tickets]))
  for (const r of receivers) if (r.linkedTo) left.set(r.linkedTo.toLowerCase(), Math.max(0, (left.get(r.linkedTo.toLowerCase()) ?? 0) - r.tickets))
  let bestGuess: number | null = null
  let bestGuessByGroup: number | null = null
  for (const r of receivers) {
    r.status = r.linkedTo ? 'tied' : r.acted ? 'acted' : 'inert'
    if (r.linkedTo) continue
    const among = only.get(low(r.address))
    const within = pointed.get(low(r.address))
    const g = guessOf(
      payers.map((p) => ({
        wallet: p.wallet,
        left: left.get(low(p.wallet)) ?? 0,
        group: p.group,
        out: (among !== undefined && !among.has(low(p.wallet))) || (within !== undefined && !within.has(p.group)),
      })),
      r.tickets,
    )
    if (r.tickets > 1) r.clues.push({ kind: 'several-tickets', tickets: r.tickets, walletsThatFit: g.walletsThatFit })
    r.guess = g.wallet
    r.guessByGroup = g.group
    if (g.wallet && (bestGuess === null || g.wallet.chance > bestGuess)) bestGuess = g.wallet.chance
    if (g.group && (bestGuessByGroup === null || g.group.chance > bestGuessByGroup)) bestGuessByGroup = g.group.chance
  }

  return {
    version: 3,
    round,
    payers,
    groups,
    receivers,
    paidOut: detail.length,
    linked: receivers.filter((r) => r.linkedTo).length,
    bestGuess,
    bestGuessByGroup,
    splits,
    summary: summarize({ payers, groups, receivers }),
    notChecked,
    parts,
  }
}

/// One clue, in words.
export function clueText(c: Clue): string {
  switch (c.kind) {
    case 'paid-to-a-payer':
      return 'the payout went to a wallet that bought tickets'
    case 'sent-by-a-payer':
      return `the claim was sent by paying wallet ${c.wallet}`
    case 'token-moved':
      return `it and paying wallet ${c.wallet} later moved the token between them`
    case 'several-tickets':
      return `what it took needs ${c.tickets} tickets, which ${c.walletsThatFit} paying wallet${c.walletsThatFit === 1 ? '' : 's'} could have held alone`
    case 'own-sender':
      return `sent without a relayer by ${c.sender}, which is a lead of its own`
    case 'first-payout':
      return "it was among the round's first payouts"
    case 'in-a-burst':
      return `${c.others} other payout${c.others === 1 ? '' : 's'} of the round came within two minutes of it`
    case 'relayer-took-part':
      return c.as === 'opener' ? 'its relayer is the wallet that opened the round' : 'its relayer also bought tickets in the round'
    case 'used-before':
      return c.funder
        ? `it was not new: its first coin came from ${c.funder}${c.sent > 0 ? `, and it had sent ${c.sent} transaction${c.sent === 1 ? '' : 's'}` : ''}`
        : `it was not new: it held coin${c.sent > 0 ? ` and had sent ${c.sent} transaction${c.sent === 1 ? '' : 's'}` : ''} before it was paid`
    case 'shares-a-funder':
      if (c.busy)
        return `its first coin came from ${c.funder}, a busy address that also first funded ${count(c.wallets.length, 'paying wallet')}: such an address funds strangers, so this ties nothing`
      return `its first coin came from ${c.funder}, which also first funded ${c.wallets.length === 1 ? `paying wallet ${c.wallets[0]}` : `${c.wallets.length} paying wallets`}`
    case 'paid-in-other-rounds':
      return `the same address was paid in round${c.rounds.length === 1 ? '' : 's'} ${c.rounds.join(', ')} too; ${c.walletsInAll} paying wallet${c.walletsInAll === 1 ? '' : 's'} of this round paid in all of them`
    case 'bought-in-other-rounds':
      return `the address itself bought tickets in round${c.rounds.length === 1 ? '' : 's'} ${c.rounds.join(', ')}`
    case 'same-destination':
      return `it and ${c.others} other receiving address${c.others === 1 ? '' : 'es'} sent the token to the same address, ${c.to}`
    case 'token-moved-through':
      return `it sent the token to ${c.via}, which passed it on to paying wallet ${c.wallet}`
    case 'rare-choice': {
      const only = (n: number) => (n === 1 ? 'the only claim' : `one of only ${n} claims`)
      const how = c.relayer ? `sent through relayer ${c.relayer}` : 'sent directly, without a relayer'
      const gift = c.gift ? 'that carried a gift of coin' : 'without a gift of coin'
      const byRelayer = c.relayerClaims * 3 < c.of
      const byGift = c.giftClaims * 3 < c.of
      if (byRelayer && byGift) return `${only(c.relayerClaims)} of ${c.of} ${how}, and ${only(c.giftClaims)} ${gift}`
      if (byRelayer) return `${only(c.relayerClaims)} of ${c.of} ${how}`
      if (byGift) return `${only(c.giftClaims)} of ${c.of} ${gift}`
      return `${only(c.claims)} of ${c.of} ${how} ${gift}`
    }
    case 'same-amounts':
      return `its claim carried exactly the fee and the gift of ${count(c.others, 'other receiving address', 'other receiving addresses')}, amounts that only ${c.claims} of the round's ${c.of} claims carry: likely claims asked for in one sitting`
    case 'soon-after-the-buy':
      if (c.held) return c.seconds < 90 ? 'paid out within a minute or so of the time its claim opened' : `paid out ${Math.round(c.seconds / 60)} min after its claim opened`
      return c.seconds < 90 ? 'paid out within a minute or so of the sale closing' : `paid out ${Math.round(c.seconds / 60)} min after the sale closed`
  }
}
