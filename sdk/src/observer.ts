import { erc20Abi, zeroAddress, type Address, type Hash, type PublicClient } from 'viem'
import { shoalAbi } from './abi.js'
import { readPayoutEvents, readRound, type Round } from './round.js'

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
  /// The receiving address took more tickets than some paying wallets hold.
  | { kind: 'several-tickets'; tickets: number; walletsThatFit: number }
  /// Sent without a relayer, by an address that is not a paying wallet: that sender is a lead of its own.
  | { kind: 'own-sender'; sender: Address }
  | { kind: 'first-payout' }
  | { kind: 'soon-after-the-buy'; seconds: number }
  /// Other payouts of the round came within two minutes of this one: one sitting, or one sender working through a list.
  | { kind: 'in-a-burst'; others: number }
  /// The relayer is no bystander: it opened the round, or bought tickets in it, so it may know more than the chain shows.
  | { kind: 'relayer-took-part'; as: 'opener' | 'payer' }
  /// The address was not new when it was paid: it had sent transactions, or held coin that somebody sent it. `funder` is who sent that first coin, when a plain transfer shows it.
  | { kind: 'used-before'; sent: number; funder: Address | null }
  /// Its first coin came from the address that also first funded these paying wallets.
  | { kind: 'shares-a-funder'; funder: Address; wallets: Address[] }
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
  tickets: number
  /// The paying wallet the chain itself ties this address to, if any.
  linkedTo: Address | null
  clues: Clue[]
  /// How long after the sale closed its first payout came, in seconds; an observer reads timing whether or not it is called a clue.
  secondsAfterClose: number | null
  /// Without a link: the observer's best guess and how often such a guess is right.
  guess: { wallet: Address; chance: number } | null
}

export type Observation = {
  round: Round
  payers: { wallet: Address; tickets: number }[]
  receivers: Receiver[]
  paidOut: number
  linked: number
  /// The best chance an observer has for any receiver the chain does not tie to a wallet; null if there is none.
  bestGuess: number | null
  /// What was not looked at, in words.
  notChecked: string[]
}

const same = (a: Address, b: Address) => a.toLowerCase() === b.toLowerCase()
const low = (a: Address) => a.toLowerCase()

/// Runs jobs a few at a time: a public node answers a handful of requests at once, not hundreds.
async function pooled<T, R>(items: T[], size: number, job: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(job))))
  return out
}

/// The first block in which an address held coin or had sent a transaction, and who sent it that coin if a plain transfer shows it.
/// Needs a node that serves old state; throws if it does not.
async function firstFunding(client: PublicClient, who: Address, before: bigint): Promise<{ block: bigint; funder: Address | null } | null> {
  const touched = async (b: bigint) => {
    const [coin, sent] = await Promise.all([client.getBalance({ address: who, blockNumber: b }), client.getTransactionCount({ address: who, blockNumber: b })])
    return coin > 0n || sent > 0
  }
  if (before < 1n || !(await touched(before))) return null
  // Step back in doubling strides to a block where the address was still untouched, then close in. A node that
  // keeps only recent state fails on the way back: the address is then old, and who funded it stays unknown.
  let hi = before
  let lo = before
  try {
    for (let stride = 1n; lo === hi; stride *= 2n) {
      const at = before > stride ? before - stride : 0n
      if (await touched(at)) {
        hi = at
        lo = at
        if (at === 0n) return { block: 0n, funder: null }
      } else lo = at
    }
    while (hi - lo > 1n) {
      const mid = (lo + hi) / 2n
      if (await touched(mid)) hi = mid
      else lo = mid
    }
  } catch {
    return { block: hi, funder: null }
  }
  const block = await client.getBlock({ blockNumber: hi, includeTransactions: true })
  const tx = block.transactions.find((t) => t.to && same(t.to, who) && t.value > 0n)
  return { block: hi, funder: tx?.from ?? null }
}

const historyEvents = shoalAbi.filter((x) => x.type === 'event' && (x.name === 'Ticket' || x.name === 'Claimed' || x.name === 'Refunded'))
type History = {
  /// Paying wallets of every round, by round.
  payers: Map<string, Map<string, Address>>
  /// The rounds each address was paid in, and the rounds each address bought tickets in.
  paid: Map<string, Set<string>>
  bought: Map<string, Set<string>>
  /// False if the search stopped before the contract's first block.
  whole: boolean
}

/// Every ticket and every payout of every round of this contract, from its public events.
async function readHistory(client: PublicClient, shoal: Address, chunk = 5000n, most = 600): Promise<History> {
  const h: History = { payers: new Map(), paid: new Map(), bought: new Map(), whole: true }
  const latest = await client.getBlockNumber()
  // Where the contract begins, if the node serves old state; otherwise the search goes back as far as it is allowed to.
  let floor = latest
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
    const l = log as unknown as { eventName: string; args: { id?: bigint; buyer?: Address; to?: Address } }
    if (l.args.id === undefined) continue
    const round = l.args.id.toString()
    if (l.eventName === 'Ticket' && l.args.buyer) {
      h.payers.set(round, (h.payers.get(round) ?? new Map()).set(low(l.args.buyer), l.args.buyer))
      put(h.bought, l.args.buyer, round)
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

export async function observe(client: PublicClient, shoal: Address, id: bigint): Promise<Observation> {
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
  const payers = [...counts.values()].sort((a, b) => b.tickets - a.tickets)
  const isPayer = (a: Address) => counts.get(a.toLowerCase())?.wallet ?? null

  // Every payout, with who sent it and when.
  const events = await readPayoutEvents(client, shoal, round)
  const detail = await Promise.all(
    events.map(async (e) => {
      const [tx, block] = await Promise.all([client.getTransaction({ hash: e.tx }), client.getBlock({ blockNumber: e.block })])
      return { ...e, sender: tx.from, time: block.timestamp }
    }),
  )
  detail.sort((a, b) => (a.block === b.block ? 0 : a.block < b.block ? -1 : 1))
  const firstBlock = detail[0]?.block

  const byReceiver = new Map<string, Receiver>()
  for (const p of detail) {
    const r = byReceiver.get(p.to.toLowerCase()) ?? { address: p.to, tickets: 0, linkedTo: null, clues: [], secondsAfterClose: null, guess: null }
    r.tickets++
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
    if (round.bought && p.time >= round.commitEnd && p.time - round.commitEnd < 3600n) add({ kind: 'soon-after-the-buy', seconds: Number(p.time - round.commitEnd) })
    byReceiver.set(p.to.toLowerCase(), r)
  }
  const receivers = [...byReceiver.values()]

  // Did a receiving address and a paying wallet move the round's token between them afterwards?
  const notChecked = ['Coin that reached a receiving address from inside another contract call: that needs a tracing node.']
  if (round.bought && receivers.length > 0 && firstBlock !== undefined) {
    try {
      const latest = await client.getBlockNumber()
      const span = 5000n
      const limit = 40
      const transfer = erc20Abi.filter((x) => x.type === 'event' && x.name === 'Transfer')
      const ours = receivers.map((r) => r.address)
      const theirs = payers.map((p) => p.wallet)
      let looked = 0
      const sentOn = new Map<string, Map<string, Address>>()
      const ranges: [bigint, bigint][] = []
      for (let from = firstBlock; from <= latest && looked < limit; from += span, looked++) {
        const to = from + span - 1n > latest ? latest : from + span - 1n
        const [out, back] = await Promise.all([
          client.getContractEvents({ address: round.token, abi: transfer, eventName: 'Transfer', args: { from: ours }, fromBlock: from, toBlock: to }),
          client.getContractEvents({ address: round.token, abi: transfer, eventName: 'Transfer', args: { from: theirs, to: ours }, fromBlock: from, toBlock: to }),
        ])
        for (const log of [...out, ...back]) {
          const a = (log as unknown as { args: { from: Address; to: Address } }).args
          const mine = byReceiver.get(a.from.toLowerCase()) ?? byReceiver.get(a.to.toLowerCase())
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
        ranges.push([from, to])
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
      notChecked.push("Token transfers between receiving addresses and paying wallets: the node did not serve the token's events.")
    }
  }

  // Was a receiving address new when it was paid? If not, who gave it its first coin, and did the same address fund a paying wallet?
  const firstPaid = new Map<string, bigint>()
  for (const p of detail) if (!firstPaid.has(low(p.to))) firstPaid.set(low(p.to), p.block)
  try {
    const before = await pooled(receivers, 6, async (r) => {
      const block = firstPaid.get(low(r.address))! - 1n
      const [first, sent] = await Promise.all([firstFunding(client, r.address, block), client.getTransactionCount({ address: r.address, blockNumber: block })])
      return { r, first, sent }
    })
    const funded = before.filter((x) => x.first !== null)
    for (const { r, first, sent } of funded) {
      r.clues.push({ kind: 'used-before', sent, funder: first!.funder })
      const payer = first!.funder && isPayer(first!.funder)
      if (payer) r.linkedTo ??= payer
    }
    const outside = funded.filter((x) => x.first!.funder && !isPayer(x.first!.funder))
    if (outside.length > 0) {
      const latest = await client.getBlockNumber()
      const sources = await pooled(payers, 6, async (p) => ({ wallet: p.wallet, funder: (await firstFunding(client, p.wallet, latest))?.funder ?? null }))
      for (const { r, first } of outside) {
        const wallets = sources.filter((s) => s.funder && same(s.funder, first!.funder!)).map((s) => s.wallet)
        if (wallets.length === 0) continue
        r.clues.push({ kind: 'shares-a-funder', funder: first!.funder!, wallets })
        if (wallets.length === 1) r.linkedTo ??= wallets[0]!
      }
    }
  } catch {
    notChecked.push('Whether a receiving address was used or funded before it was paid: this node does not serve old state.')
  }

  // The same address in other rounds of this contract. Its owner paid in each of them, so only wallets that paid in all of them are left.
  const only = new Map<string, Set<string>>()
  try {
    const h = await readHistory(client, shoal)
    const here = id.toString()
    for (const r of receivers) {
      const elsewhere = [...(h.paid.get(low(r.address)) ?? [])].filter((x) => x !== here)
      const boughtIn = [...(h.bought.get(low(r.address)) ?? [])].filter((x) => x !== here)
      if (boughtIn.length > 0) r.clues.push({ kind: 'bought-in-other-rounds', rounds: boughtIn })
      if (elsewhere.length === 0) continue
      const inAll = payers.map((p) => p.wallet).filter((w) => elsewhere.every((x) => h.payers.get(x)?.has(low(w))))
      r.clues.push({ kind: 'paid-in-other-rounds', rounds: elsewhere, walletsInAll: inAll.length })
      if (inAll.length === 1) r.linkedTo ??= inAll[0]!
      else if (inAll.length > 1) only.set(low(r.address), new Set(inAll.map(low)))
    }
    if (!h.whole) notChecked.push("The contract's oldest rounds: the search for the same address in other rounds stopped before the contract's first block.")
  } catch {
    notChecked.push('The same address in other rounds of this contract: the node did not serve the events.')
  }
  notChecked.push(
    'Whether a paying wallet was active on the chain around the time of a payout, and coin sent to a receiving address after it was paid: both need an index of every transaction.',
  )

  // What is left for a guess: tickets not already tied to their wallet.
  const left = new Map(payers.map((p) => [p.wallet.toLowerCase(), p.tickets]))
  for (const r of receivers) if (r.linkedTo) left.set(r.linkedTo.toLowerCase(), Math.max(0, (left.get(r.linkedTo.toLowerCase()) ?? 0) - r.tickets))
  let bestGuess: number | null = null
  for (const r of receivers) {
    if (r.linkedTo) continue
    // All of an address's tickets belong to one wallet or to several; the single-wallet reading is the observer's sharpest.
    const among = only.get(low(r.address))
    const weights = payers.map((p) => ({ wallet: p.wallet, w: among && !among.has(low(p.wallet)) ? 0 : choose(left.get(p.wallet.toLowerCase()) ?? 0, r.tickets) }))
    const total = weights.reduce((s, x) => s + x.w, 0)
    const fit = weights.filter((x) => x.w > 0)
    if (r.tickets > 1) r.clues.push({ kind: 'several-tickets', tickets: r.tickets, walletsThatFit: fit.length })
    if (total > 0) {
      const top = weights.reduce((a, b) => (b.w > a.w ? b : a))
      r.guess = { wallet: top.wallet, chance: top.w / total }
      if (bestGuess === null || r.guess.chance > bestGuess) bestGuess = r.guess.chance
    }
  }

  return { round, payers, receivers, paidOut: detail.length, linked: receivers.filter((r) => r.linkedTo).length, bestGuess, notChecked }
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
      return `it took ${c.tickets} tickets, which ${c.walletsThatFit} paying wallet${c.walletsThatFit === 1 ? '' : 's'} could have held alone`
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
      return `its first coin came from ${c.funder}, which also first funded ${c.wallets.length === 1 ? `paying wallet ${c.wallets[0]}` : `${c.wallets.length} paying wallets`}`
    case 'paid-in-other-rounds':
      return `the same address was paid in round${c.rounds.length === 1 ? '' : 's'} ${c.rounds.join(', ')} too; ${c.walletsInAll} paying wallet${c.walletsInAll === 1 ? '' : 's'} of this round paid in all of them`
    case 'bought-in-other-rounds':
      return `the address itself bought tickets in round${c.rounds.length === 1 ? '' : 's'} ${c.rounds.join(', ')}`
    case 'same-destination':
      return `it and ${c.others} other receiving address${c.others === 1 ? '' : 'es'} sent the token to the same address, ${c.to}`
    case 'token-moved-through':
      return `it sent the token to ${c.via}, which passed it on to paying wallet ${c.wallet}`
    case 'soon-after-the-buy':
      return c.seconds < 90 ? 'paid out within a minute or so of the sale closing' : `paid out ${Math.round(c.seconds / 60)} min after the sale closed`
  }
}
