import { encodeFunctionData, erc20Abi, zeroAddress, type Address, type Hash, type Hex, type PublicClient, type WalletClient } from 'viem'
import { shoalAbi } from './abi.js'
import { MAX_INVITATIONS_PER_CALL, MAX_INVITES_PER_CALL } from './constants.js'
import { coreRefusalAbi, sealedOpeningAbi } from './openfour.js'
import type { Proof } from './proof.js'

type Ctx = { publicClient: PublicClient; wallet: WalletClient; shoal: Address }

async function send(ctx: Ctx, request: unknown): Promise<Hash> {
  const hash = await ctx.wallet.writeContract(request as never)
  let how = ''
  const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash, onReplaced: (r) => (how = r.reason) })
  // A wallet may send the same call again with a higher fee; anything else in its place means this one was not made.
  if (receipt.transactionHash !== hash && how !== 'repriced') throw new Error(`Transaction ${hash} was replaced by ${receipt.transactionHash}.`)
  if (receipt.status !== 'success') throw new Error(`Transaction ${receipt.transactionHash} failed.`)
  return receipt.transactionHash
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
  /// The fewest different wallets that must take tickets for the buy to be made; no rule if left out.
  minWallets?: number
  /// Who alone may make the buy for the first five minutes after the sale closes; anyone at once if left out.
  runner?: Address
  /// Seconds after the buy before the first part of a share can be claimed; at once if left out.
  claimDelay?: number
  /// How many equal parts a share is released in, 1 to 8; all at once if left out.
  parts?: number
  /// Seconds from one part to the next; needed with more than one part.
  partInterval?: number
  /// Wallets that may buy tickets, by address.
  invited?: readonly Address[]
  /// Private invitations: the commitments invited people sent, see
  /// `parseInvitationCode`. A round given neither list is open to all.
  invitations?: readonly bigint[]
}

/// Opens a round and returns its id. Lists longer than one call takes are
/// finished with `invite` and `invitePrivately` right after, before this
/// returns. With a least number of wallets, the first call must already
/// invite that many, so the longer list should be the one that covers it.
export async function createRound(ctx: Ctx, r: NewRound): Promise<{ hash: Hash; id: bigint }> {
  const invited = r.invited ?? []
  const invitations = r.invitations ?? []
  const made = await openRound(ctx, r, invited.slice(0, MAX_INVITES_PER_CALL), invitations.slice(0, MAX_INVITATIONS_PER_CALL))
  if (invited.length > MAX_INVITES_PER_CALL) await invite(ctx, made.id, invited.slice(MAX_INVITES_PER_CALL))
  if (invitations.length > MAX_INVITATIONS_PER_CALL) await invitePrivately(ctx, made.id, invitations.slice(MAX_INVITATIONS_PER_CALL))
  return made
}

async function openRound(ctx: Ctx, r: NewRound, invited: readonly Address[], invitations: readonly bigint[]): Promise<{ hash: Hash; id: bigint }> {
  const parts = r.parts ?? 1
  const args = [
    {
      token: r.token,
      ticketSize: r.ticketSize,
      minTokensPerTicket: r.minTokensPerTicket,
      minTickets: r.minTickets,
      maxTickets: r.maxTickets,
      commitEnd: r.commitEnd,
      executeEnd: r.executeEnd,
      maxPerWallet: r.maxPerWallet ?? 0,
      minWallets: r.minWallets ?? 0,
      runner: r.runner ?? zeroAddress,
      claimDelay: r.claimDelay ?? 0,
      parts,
      partInterval: parts > 1 ? (r.partInterval ?? 0) : 0,
    },
    invited,
    invitations,
  ] as const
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

/// Names the opening round of a sealed launch: the one round on Shoal whose
/// buy opens the token. Only the launch's opener can, only once, and only a
/// round of their own for that token whose tickets are still sold and whose
/// terms meet the rules for an opening round (`OPENING_RULES`). It cannot be
/// changed afterwards. `module` is the token's own trade module, as
/// `readSealedLaunch` gives it.
export async function nameOpeningRound(ctx: Ctx, module: Address, id: bigint): Promise<Hash> {
  const { request } = await ctx.publicClient.simulateContract({
    address: module,
    abi: sealedOpeningAbi,
    functionName: 'nameOpeningRound',
    args: [id],
    account: account(ctx),
  })
  return send(ctx, request)
}

/// Adds invited wallets to a round that was opened with a list, while its
/// tickets are sold. Only the round's opener can; a wallet is never taken off.
/// Sent in as many transactions as the list needs; returns the last one.
export async function invite(ctx: Ctx, id: bigint, wallets: readonly Address[]): Promise<Hash> {
  if (wallets.length === 0) throw new Error('Name at least one wallet to invite.')
  let hash: Hash = '0x'
  for (let i = 0; i < wallets.length; i += MAX_INVITES_PER_CALL) {
    const { request } = await ctx.publicClient.simulateContract({
      address: ctx.shoal,
      abi: shoalAbi,
      functionName: 'invite',
      args: [id, wallets.slice(i, i + MAX_INVITES_PER_CALL)],
      account: account(ctx),
    })
    hash = await send(ctx, request)
  }
  return hash
}

/// Gives out private invitations in a round that was opened with a list,
/// while its tickets are sold. Only the round's opener can; an invitation is
/// never taken back. Sent in as many transactions as the list needs; returns
/// the last one.
export async function invitePrivately(ctx: Ctx, id: bigint, commitments: readonly bigint[]): Promise<Hash> {
  if (commitments.length === 0) throw new Error('Give at least one invitation code.')
  let hash: Hash = '0x'
  for (let i = 0; i < commitments.length; i += MAX_INVITATIONS_PER_CALL) {
    const { request } = await ctx.publicClient.simulateContract({
      address: ctx.shoal,
      abi: shoalAbi,
      functionName: 'invitePrivately',
      args: [id, commitments.slice(i, i + MAX_INVITATIONS_PER_CALL)],
      account: account(ctx),
    })
    hash = await send(ctx, request)
  }
  return hash
}

/// Lets Shoal take the price of some tickets from the wallet, for a round paid in a quote asset.
async function allow(ctx: Ctx, quote: Address | null, cost: bigint): Promise<void> {
  if (!quote) return
  const owner = account(ctx).address
  const allowed = await ctx.publicClient.readContract({ address: quote, abi: erc20Abi, functionName: 'allowance', args: [owner, ctx.shoal] })
  if (allowed < cost) {
    const { request } = await ctx.publicClient.simulateContract({ address: quote, abi: erc20Abi, functionName: 'approve', args: [ctx.shoal, cost], account: account(ctx) })
    await send(ctx, request)
  }
}

/// Buys one ticket per commitment with a private invitation. `invitation` is
/// the proof from `proveInvitation`, made for this wallet and exactly these
/// commitments.
export async function buyTicketsInvited(ctx: Ctx, id: bigint, commitments: readonly bigint[], invitation: Proof, ticketSize: bigint, quote: Address | null = null): Promise<Hash> {
  const cost = ticketSize * BigInt(commitments.length)
  await allow(ctx, quote, cost)
  const { request } = await ctx.publicClient.simulateContract({
    address: ctx.shoal,
    abi: shoalAbi,
    functionName: 'buyTicketsInvited',
    args: [id, commitments, invitation],
    value: quote ? 0n : cost,
    account: account(ctx),
  })
  return send(ctx, request)
}

/// Buys one ticket per commitment. For a round paid in a quote asset, pass
/// that asset as `quote`: the wallet first allows Shoal to take exactly the
/// price of these tickets, if it has not already.
export async function buyTickets(ctx: Ctx, id: bigint, commitments: readonly bigint[], ticketSize: bigint, quote: Address | null = null): Promise<Hash> {
  const cost = ticketSize * BigInt(commitments.length)
  await allow(ctx, quote, cost)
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
    // With the Core's refusals, so that a buy a sealed token refuses is named and not shown as raw data.
    abi: [...shoalAbi, ...coreRefusalAbi],
    functionName: 'execute',
    args: [id],
    account: account(ctx),
  })
  return send(ctx, request)
}

/// Makes the round's buy without showing it in the public mempool first. The
/// transaction is signed here and handed only to `privateRpcUrl`, a private
/// transaction endpoint that passes it to block builders; nothing but reads
/// goes to the public node. A buy that waits in the public mempool can be
/// stepped in front of, up to the round's price limit; one that is first seen
/// inside its block cannot.
///
/// The wallet must sign here (a local key, as a relayer has). A browser wallet
/// sends through whatever node it is set to, so there the private endpoint is
/// chosen in the wallet, or the buy is left to a relayer.
export async function executePrivately(ctx: Ctx, id: bigint, privateRpcUrl: string, waitMs = 30_000): Promise<Hash> {
  const a = account(ctx)
  if (a.type !== 'local' || !a.signTransaction)
    throw new Error('A private send needs a wallet that signs here. Set the private endpoint in your wallet, or let a relayer make the buy.')
  // Checked against the public node first, so a buy that would fail is never sent.
  await ctx.publicClient.simulateContract({ address: ctx.shoal, abi: [...shoalAbi, ...coreRefusalAbi], functionName: 'execute', args: [id], account: a })
  const data = encodeFunctionData({ abi: shoalAbi, functionName: 'execute', args: [id] })
  // Room above the estimate, since the price may move before the block.
  const gas = ((await ctx.publicClient.estimateContractGas({ address: ctx.shoal, abi: shoalAbi, functionName: 'execute', args: [id], account: a })) * 13n) / 10n
  const prepared = await ctx.wallet.prepareTransactionRequest({ account: a, to: ctx.shoal, data, gas, chain: ctx.wallet.chain } as never)
  const raw = await a.signTransaction(prepared as never)
  const hash = await sendRaw(privateRpcUrl, raw)
  // A private endpoint may take a transaction and never land it; do not wait long for it.
  const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash, timeout: waitMs })
  if (receipt.transactionHash !== hash) throw new Error(`Transaction ${hash} was replaced by ${receipt.transactionHash}.`)
  if (receipt.status !== 'success') throw new Error(`Transaction ${hash} failed.`)
  return hash
}

async function sendRaw(url: string, raw: Hex): Promise<Hash> {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [raw] }),
  })
  const body = (await r.json().catch(() => ({}))) as { result?: unknown; error?: { message?: string } }
  if (!r.ok || typeof body.result !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(body.result)) {
    throw new Error(`The private endpoint did not take the transaction${body.error?.message ? `: ${body.error.message}` : '.'}`)
  }
  return body.result as Hash
}

/// `part` is which part of the share the proof claims, counted from 0; the first if left out.
export type Spend = { id: bigint; part?: number; proof: Proof; to: Address; relayer: Address; fee: bigint; gift?: bigint }

export async function claim(ctx: Ctx, s: Spend): Promise<Hash> {
  const { request } = await ctx.publicClient.simulateContract({
    address: ctx.shoal,
    abi: shoalAbi,
    functionName: 'claim',
    args: [s.id, s.part ?? 0, s.proof, s.to, s.relayer, s.fee, s.gift ?? 0n],
    value: s.gift ?? 0n,
    account: account(ctx),
  })
  return send(ctx, request)
}

/// Pays back every ticket `payer` bought in a failed round, to `payer` itself.
/// Anyone may send it for any wallet that paid; it needs no proof and no
/// ticket key. Without `payer` it is the sending wallet's own refund.
export async function refund(ctx: Ctx, id: bigint, payer?: Address): Promise<Hash> {
  const { request } = await ctx.publicClient.simulateContract({
    address: ctx.shoal,
    abi: shoalAbi,
    functionName: 'refund',
    args: [id, payer ?? account(ctx).address],
    account: account(ctx),
  })
  return send(ctx, request)
}
