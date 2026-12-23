import { erc20Abi, zeroAddress, type Address, type PublicClient } from 'viem'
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
  spent: number
  bought: boolean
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

export async function isSpent(client: PublicClient, shoal: Address, id: bigint, nullifier: bigint): Promise<boolean> {
  return client.readContract({ address: shoal, abi: shoalAbi, functionName: 'nullifierUsed', args: [id, nullifier] })
}

/// The largest fee a relayer may take from one spend of this round.
export function maxFee(round: Round, action: 'claim' | 'refund'): bigint {
  return ((action === 'claim' ? round.tokensPerTicket : round.ticketSize) * 1_000n) / 10_000n
}
