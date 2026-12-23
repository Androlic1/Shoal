import { erc20Abi, type Address, type Hash, type PublicClient, type WalletClient } from 'viem'
import { shoalAbi } from './abi.js'
import type { Proof } from './proof.js'

type Ctx = { publicClient: PublicClient; wallet: WalletClient; shoal: Address }

async function send(ctx: Ctx, request: unknown): Promise<Hash> {
  const hash = await ctx.wallet.writeContract(request as never)
  const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`Transaction ${hash} failed.`)
  return hash
}

/// The wallet's account as the wallet holds it: a local key signs here, an
/// injected wallet is asked to sign.
function account(ctx: Ctx) {
  const a = ctx.wallet.account
  if (!a) throw new Error('The wallet has no account.')
  return a
}

export type NewRound = {
  token: Address
  ticketSize: bigint
  minTokensPerTicket: bigint
  minTickets: number
  maxTickets: number
  commitEnd: bigint
  executeEnd: bigint
  /// The most tickets one wallet may buy; none if left out.
  maxPerWallet?: number
}

/// Opens a round and returns its id.
export async function createRound(ctx: Ctx, r: NewRound): Promise<{ hash: Hash; id: bigint }> {
  const args = [r.token, r.ticketSize, r.minTokensPerTicket, r.minTickets, r.maxTickets, r.commitEnd, r.executeEnd, r.maxPerWallet ?? 0] as const
  const { request, result } = await ctx.publicClient.simulateContract({
    address: ctx.shoal,
    abi: shoalAbi,
    functionName: 'createRound',
    args,
    account: account(ctx),
  })
  const hash = await send(ctx, request)
  const receipt = await ctx.publicClient.getTransactionReceipt({ hash })
  // The id is in the event; the simulated result is only a fallback.
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() === ctx.shoal.toLowerCase() && log.topics.length === 4 && log.topics[1]) {
      return { hash, id: BigInt(log.topics[1]) }
    }
  }
  return { hash, id: result }
}

/// Buys one ticket per commitment. For a round paid in a quote asset, pass
/// that asset as `quote`: the wallet first allows Shoal to take exactly the
/// price of these tickets, if it has not already.
export async function buyTickets(ctx: Ctx, id: bigint, commitments: readonly bigint[], ticketSize: bigint, quote: Address | null = null): Promise<Hash> {
  const cost = ticketSize * BigInt(commitments.length)
  if (quote) {
    const owner = account(ctx).address
    const allowed = await ctx.publicClient.readContract({ address: quote, abi: erc20Abi, functionName: 'allowance', args: [owner, ctx.shoal] })
    if (allowed < cost) {
      const { request } = await ctx.publicClient.simulateContract({ address: quote, abi: erc20Abi, functionName: 'approve', args: [ctx.shoal, cost], account: account(ctx) })
      await send(ctx, request)
    }
  }
  const { request } = await ctx.publicClient.simulateContract({
    address: ctx.shoal,
    abi: shoalAbi,
    functionName: 'buyTickets',
    args: [id, commitments],
    value: quote ? 0n : cost,
    account: account(ctx),
  })
  return send(ctx, request)
}

export async function execute(ctx: Ctx, id: bigint): Promise<Hash> {
  const { request } = await ctx.publicClient.simulateContract({
    address: ctx.shoal,
    abi: shoalAbi,
    functionName: 'execute',
    args: [id],
    account: account(ctx),
  })
  return send(ctx, request)
}

export type Spend = { id: bigint; proof: Proof; to: Address; relayer: Address; fee: bigint; gift?: bigint }

export async function claim(ctx: Ctx, s: Spend): Promise<Hash> {
  const { request } = await ctx.publicClient.simulateContract({
    address: ctx.shoal,
    abi: shoalAbi,
    functionName: 'claim',
    args: [s.id, s.proof, s.to, s.relayer, s.fee, s.gift ?? 0n],
    value: s.gift ?? 0n,
    account: account(ctx),
  })
  return send(ctx, request)
}

export async function refund(ctx: Ctx, s: Spend): Promise<Hash> {
  const { request } = await ctx.publicClient.simulateContract({
    address: ctx.shoal,
    abi: shoalAbi,
    functionName: 'refund',
    args: [s.id, s.proof, s.to, s.relayer, s.fee],
    account: account(ctx),
  })
  return send(ctx, request)
}
