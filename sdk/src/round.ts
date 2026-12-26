import { erc20Abi, getAddress, zeroAddress, type Address, type Hash, type PublicClient } from 'viem'
import { shoalAbi } from './abi.js'
import { STATES, type StateName } from './constants.js'

export type Round = {
  id: bigint
  token: Address
  core: Address
  creator: Address
  /// Who alone may make the buy for the first five minutes after the sale closes; null for anyone at once.
  runner: Address | null
  /// What tickets are paid in: null for the native coin, else the token's quote asset.
  quote: Address | null
  /// The most tickets one wallet may buy; zero for no limit.
  maxPerWallet: number
  /// The buy is made only if at least this many different wallets took tickets; zero for no rule.
  minWallets: number
  /// How many different wallets have taken tickets so far.
  wallets: number
  commitEnd: bigint
  executeEnd: bigint
  minTickets: number
  maxTickets: number
  tickets: number
  /// Claims made, or tickets paid back in a failed round. A round that
  /// releases shares in parts counts every part of every ticket.
  spent: number
  bought: boolean
  /// How many wallets are invited by address.
  invited: number
  /// How many private invitations the round has given out. A round with
  /// neither is open to all.
  invitations: number
  /// Seconds after the buy before the first part of a share can be claimed; zero for at once.
  claimDelay: number
  /// How many equal parts a share is released in; one for all at once.
  parts: number
  /// Seconds from one part to the next; zero with a single part.
  partInterval: number
  /// When the buy was made, in seconds; zero until then.
  boughtAt: bigint
  /// From when shares can be claimed: the buy's time plus the delay; zero until the buy is made.
  claimsOpenAt: bigint
  ticketSize: bigint
  minTokensPerTicket: bigint
  tokensPerTicket: bigint
  backPerTicket: bigint
  state: StateName
}

export type TokenInfo = { address: Address; name: string; symbol: string; decimals: number }

export async function readRoundCount(client: PublicClient, shoal: Address): Promise<bigint> {
  return client.readContract({ address: shoal, abi: shoalAbi, functionName: 'roundCount' })
}

export async function readRound(client: PublicClient, shoal: Address, id: bigint): Promise<Round> {
  const [r, s] = await Promise.all([
    client.readContract({ address: shoal, abi: shoalAbi, functionName: 'roundOf', args: [id] }),
    client.readContract({ address: shoal, abi: shoalAbi, functionName: 'stateOf', args: [id] }),
  ])
  return {
    id,
    token: r.token,
    core: r.core,
    creator: r.creator,
    runner: r.runner === zeroAddress ? null : r.runner,
    quote: r.quote === zeroAddress ? null : r.quote,
    maxPerWallet: r.maxPerWallet,
    minWallets: r.minWallets,
    wallets: r.wallets,
    commitEnd: r.commitEnd,
    executeEnd: r.executeEnd,
    minTickets: r.minTickets,
    maxTickets: r.maxTickets,
    tickets: r.tickets,
    spent: r.spent,
    bought: r.bought,
    invited: r.invited,
    invitations: r.invitations,
    claimDelay: r.claimDelay,
    parts: r.parts,
    partInterval: r.partInterval,
    boughtAt: r.boughtAt,
    claimsOpenAt: r.bought ? r.boughtAt + BigInt(r.claimDelay) : 0n,
    ticketSize: r.ticketSize,
    minTokensPerTicket: r.minTokensPerTicket,
    tokensPerTicket: r.tokensPerTicket,
    backPerTicket: r.backPerTicket,
    state: STATES[s] ?? 'None',
  }
}

/// Every round, newest first.
export async function readRounds(client: PublicClient, shoal: Address): Promise<Round[]> {
  const count = await readRoundCount(client, shoal)
  const ids = Array.from({ length: Number(count) }, (_, i) => count - BigInt(i))
  const out: Round[] = []
  for (let i = 0; i < ids.length; i += 8) {
    out.push(...(await Promise.all(ids.slice(i, i + 8).map((id) => readRound(client, shoal, id)))))
  }
  return out
}

/// A round's tickets in the order they were bought, read from the contract.
export async function readTickets(client: PublicClient, shoal: Address, id: bigint, page = 500): Promise<bigint[]> {
  const all: bigint[] = []
  for (;;) {
    const part = await client.readContract({
      address: shoal,
      abi: shoalAbi,
      functionName: 'ticketsOf',
      args: [id, BigInt(all.length), BigInt(page)],
    })
    all.push(...part)
    if (part.length < page) return all
  }
}

export async function readTree(client: PublicClient, shoal: Address, id: bigint): Promise<{ root: bigint; depth: number; size: number }> {
  const [root, depth, size] = await client.readContract({ address: shoal, abi: shoalAbi, functionName: 'treeOf', args: [id] })
  return { root, depth: Number(depth), size: Number(size) }
}

const tokenCache = new Map<string, TokenInfo>()

export async function readToken(client: PublicClient, token: Address): Promise<TokenInfo> {
  const key = `${client.chain?.id ?? 0}:${token.toLowerCase()}`
  const hit = tokenCache.get(key)
  if (hit) return hit
  const [name, symbol, decimals] = await Promise.all([
    client.readContract({ address: token, abi: erc20Abi, functionName: 'name' }).catch(() => 'Unknown'),
    client.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }).catch(() => '???'),
    client.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }).catch(() => 18),
  ])
  const info = { address: token, name, symbol, decimals }
  tokenCache.set(key, info)
  return info
}

/// Asks the node about one ticket's mark. The question itself tells the node
/// which ticket the asker cares about, so a holder's own page must not use it
/// for its own tickets: see readPayouts.
export async function isSpent(client: PublicClient, shoal: Address, id: bigint, nullifier: bigint): Promise<boolean> {
  return client.readContract({ address: shoal, abi: shoalAbi, functionName: 'nullifierUsed', args: [id, nullifier] })
}

export class HistoryUnavailable extends Error {}

/// How many tickets of a failed round `wallet` can still take back: what it
/// bought, or zero once it has been paid back. Before a round fails this is
/// simply how many tickets the wallet has bought.
export async function ticketsBoughtBy(client: PublicClient, shoal: Address, id: bigint, wallet: Address): Promise<number> {
  return client.readContract({ address: shoal, abi: shoalAbi, functionName: 'boughtBy', args: [id, wallet] })
}

/// Whether `wallet` may buy tickets in a round: any wallet in a round open to
/// all, only an invited one in a round with a list.
export async function isInvited(client: PublicClient, shoal: Address, id: bigint, wallet: Address): Promise<boolean> {
  return client.readContract({ address: shoal, abi: shoalAbi, functionName: 'isInvited', args: [id, wallet] })
}

/// Reads a list of wallets as people paste it: one to a line, or separated by
/// commas, semicolons or spaces. Each address is given back once, in the form
/// with its checksum; whatever is not an address is given back as it was
/// written, with the line it stood on, so that it can be shown and corrected.
export function parseWallets(text: string): { wallets: Address[]; bad: { line: number; text: string }[]; repeats: number } {
  const wallets: Address[] = []
  const seen = new Set<string>()
  const bad: { line: number; text: string }[] = []
  let repeats = 0
  text.split('\n').forEach((row, i) => {
    for (const part of row.split(/[\s,;]+/)) {
      if (part === '') continue
      // Lower case first: a list copied from elsewhere may carry no checksum, or another tool's.
      if (!/^0x[0-9a-fA-F]{40}$/.test(part) || /^0x0{40}$/.test(part)) bad.push({ line: i + 1, text: part.length > 60 ? `${part.slice(0, 60)}…` : part })
      else if (seen.has(part.toLowerCase())) repeats++
      else {
        seen.add(part.toLowerCase())
        wallets.push(getAddress(part.toLowerCase()))
      }
    }
  })
  return { wallets, bad, repeats }
}

const payoutEvents = shoalAbi.filter((x) => x.type === 'event' && x.name === 'Claimed')
/// `gift` is the coin the relayer added for the receiving address, zero if none.
/// `fee` is what the relayer took, in tokens, zero for a claim sent directly.
/// `part` is which part of the share was claimed, counted from 0.
export type Payout = { nullifier: bigint; to: Address; relayer: Address; block: bigint; tx: Hash; gift: bigint; fee: bigint; part: number }
const payoutCache = new Map<string, Payout[]>()

/// Every claim of a round, by its mark, with where the share went. A round
/// that releases shares in parts has one mark for every part of a ticket: read from the round's public events, so the request is the
/// same whoever makes it and says nothing about which tickets are the
/// reader's. `spent` is the round's own count of claimed tickets; the search
/// goes back from the newest block and stops when it has found that many.
/// A round that did not buy has no claims: its tickets are paid back to the
/// wallets that bought them, which carries no mark.
/// Throws HistoryUnavailable if the node will not serve the events.
export async function readPayouts(client: PublicClient, shoal: Address, round: Pick<Round, 'id' | 'state' | 'spent' | 'commitEnd'>, chunk = 5000n): Promise<Map<bigint, Address>> {
  return new Map((await readPayoutEvents(client, shoal, round, chunk)).map((p) => [p.nullifier, p.to]))
}

/// The same, with each payout's relayer, block and transaction.
export async function readPayoutEvents(client: PublicClient, shoal: Address, round: Pick<Round, 'id' | 'state' | 'spent' | 'commitEnd'>, chunk = 5000n): Promise<Payout[]> {
  const found = new Map<bigint, Payout>()
  if (round.state !== 'Bought' || round.spent === 0) return []
  const key = `${shoal.toLowerCase()}:${round.id}:${round.spent}`
  const hit = payoutCache.get(key)
  if (hit) return hit
  try {
    const latest = await client.getBlock()
    // Nothing is paid out before the sale closes: no need to look further back than that, with room for uneven block times.
    const span = 20_000n
    const older = latest.number > span ? await client.getBlock({ blockNumber: latest.number - span }) : null
    const perBlockMs = older ? Number(((latest.timestamp - older.timestamp) * 1000n) / span) || 1 : 1000
    const age = latest.timestamp > round.commitEnd ? latest.timestamp - round.commitEnd : 0n
    const back = (age * 1000n * 13n) / (BigInt(perBlockMs) * 10n) + 2n * chunk
    const floor = latest.number > back ? latest.number - back : 0n
    let to = latest.number
    while (found.size < round.spent && to >= floor) {
      // The newest blocks first and alone: most payouts are recent, and a node serves those most readily.
      const first = to === latest.number
      const size = first ? (chunk < 500n ? chunk : 500n) : chunk
      const ranges: [bigint, bigint][] = []
      for (let k = 0; k < (first ? 1 : 6) && to >= floor; k++) {
        const from = to >= size ? to - size + 1n : 0n
        ranges.push([from, to])
        if (from === 0n) {
          to = -1n
          break
        }
        to = from - 1n
      }
      const pages = await Promise.all(ranges.map(([fromBlock, toBlock]) => client.getContractEvents({ address: shoal, abi: payoutEvents, fromBlock, toBlock })))
      for (const log of pages.flat()) {
        const l = log as unknown as {
          blockNumber: bigint
          transactionHash: Hash
          args: { id?: bigint; part?: number; nullifier?: bigint; to?: Address; relayer?: Address; feeTokens?: bigint; gift?: bigint }
        }
        const a = l.args
        if (a.id === round.id && a.nullifier !== undefined && a.to)
          found.set(a.nullifier, {
            nullifier: a.nullifier,
            to: a.to,
            relayer: a.relayer ?? zeroAddress,
            block: l.blockNumber,
            tx: l.transactionHash,
            gift: a.gift ?? 0n,
            fee: a.feeTokens ?? 0n,
            part: a.part ?? 0,
          })
      }
      if (to < 0n) break
    }
  } catch (e) {
    throw new HistoryUnavailable(`The node did not serve this round's events: ${(e as Error).message.split('\n')[0]}`)
  }
  if (found.size < round.spent) throw new HistoryUnavailable("The node's events do not reach back to all of this round's payouts.")
  const all = [...found.values()]
  payoutCache.set(key, all)
  return all
}

/// What one ticket gets with a part: tokens, and what the buy left unspent.
/// The parts are equal and the last takes what the division leaves over, as
/// in the contract's partShare.
export function partShare(round: Pick<Round, 'tokensPerTicket' | 'backPerTicket' | 'parts'>, part: number): { tokens: bigint; back: bigint } {
  const n = BigInt(Math.max(round.parts, 1))
  const of = (whole: bigint) => (part + 1 === Number(n) ? whole - (whole / n) * (n - 1n) : whole / n)
  if (part < 0 || part >= Number(n)) return { tokens: 0n, back: 0n }
  return { tokens: of(round.tokensPerTicket), back: of(round.backPerTicket) }
}

/// From when a part can be claimed, in seconds; zero until the buy is made.
export function partOpensAt(round: Pick<Round, 'bought' | 'boughtAt' | 'claimDelay' | 'partInterval'>, part: number): bigint {
  return round.bought ? round.boughtAt + BigInt(round.claimDelay) + BigInt(part) * BigInt(round.partInterval) : 0n
}

/// How many claims empty a bought round: every part of every ticket.
export function claimsInAll(round: Pick<Round, 'tickets' | 'parts'>): number {
  return round.tickets * Math.max(round.parts, 1)
}

/// The largest fee a relayer may take from the claim of one part of this round.
export function maxFee(round: Round, part = 0): bigint {
  return (partShare(round, part).tokens * 1_000n) / 10_000n
}

/// A round's private invitations in the order they were given, read from the
/// contract. They are commitments: none of them names a wallet.
export async function readInvitations(client: PublicClient, shoal: Address, id: bigint, page = 500): Promise<bigint[]> {
  const all: bigint[] = []
  for (;;) {
    const part = await client.readContract({ address: shoal, abi: shoalAbi, functionName: 'invitationsOf', args: [id, BigInt(all.length), BigInt(page)] })
    all.push(...part)
    if (part.length < page) return all
  }
}

/// The wallet that used the invitation with this mark in a round; null if none has.
export async function invitationUsedBy(client: PublicClient, shoal: Address, id: bigint, nullifier: bigint): Promise<Address | null> {
  const who = await client.readContract({ address: shoal, abi: shoalAbi, functionName: 'invitationUsedBy', args: [id, nullifier] })
  return who === zeroAddress ? null : who
}
