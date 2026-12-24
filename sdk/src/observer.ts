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
  const notChecked = [
    'Coin sent to a receiving address inside another contract call: that needs a tracing node. A plain transfer of coin from a paying wallet would show in an explorer.',
  ]
  if (round.bought && receivers.length > 0 && firstBlock !== undefined) {
    try {
      const latest = await client.getBlockNumber()
      const span = 5000n
      const limit = 40
      const transfer = erc20Abi.filter((x) => x.type === 'event' && x.name === 'Transfer')
      const ours = receivers.map((r) => r.address)
      const theirs = payers.map((p) => p.wallet)
      let looked = 0
      for (let from = firstBlock; from <= latest && looked < limit; from += span, looked++) {
        const to = from + span - 1n > latest ? latest : from + span - 1n
        const [out, back] = await Promise.all([
          client.getContractEvents({ address: round.token, abi: transfer, eventName: 'Transfer', args: { from: ours, to: theirs }, fromBlock: from, toBlock: to }),
          client.getContractEvents({ address: round.token, abi: transfer, eventName: 'Transfer', args: { from: theirs, to: ours }, fromBlock: from, toBlock: to }),
        ])
        for (const log of [...out, ...back]) {
          const a = (log as unknown as { args: { from: Address; to: Address } }).args
          const mine = byReceiver.get(a.from.toLowerCase()) ?? byReceiver.get(a.to.toLowerCase())
          const wallet = isPayer(a.from) ?? isPayer(a.to)
          if (!mine || !wallet || !log.transactionHash) continue
          if (!mine.clues.some((c) => c.kind === 'token-moved' && same(c.wallet, wallet))) mine.clues.push({ kind: 'token-moved', wallet, tx: log.transactionHash })
          mine.linkedTo ??= wallet
        }
      }
      if (firstBlock + span * BigInt(limit) <= latest)
        notChecked.push(`Token transfers between receiving addresses and paying wallets later than ${limit * Number(span)} blocks after the first payout.`)
    } catch {
      notChecked.push("Token transfers between receiving addresses and paying wallets: the node did not serve the token's events.")
    }
  }

  // What is left for a guess: tickets not already tied to their wallet.
  const left = new Map(payers.map((p) => [p.wallet.toLowerCase(), p.tickets]))
  for (const r of receivers) if (r.linkedTo) left.set(r.linkedTo.toLowerCase(), Math.max(0, (left.get(r.linkedTo.toLowerCase()) ?? 0) - r.tickets))
  let bestGuess: number | null = null
  for (const r of receivers) {
    if (r.linkedTo) continue
    // All of an address's tickets belong to one wallet or to several; the single-wallet reading is the observer's sharpest.
    const weights = payers.map((p) => ({ wallet: p.wallet, w: choose(left.get(p.wallet.toLowerCase()) ?? 0, r.tickets) }))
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
    case 'soon-after-the-buy':
      return c.seconds < 90 ? 'paid out within a minute or so of the sale closing' : `paid out ${Math.round(c.seconds / 60)} min after the sale closed`
  }
}
