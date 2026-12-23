import { isAddress, type Address, type Hash, type PublicClient, type WalletClient } from 'viem'
import { shoalAbi } from './abi.js'
import { ACTION_CLAIM, ACTION_REFUND } from './constants.js'
import { messageFor, proofFromJson, proofToJson, spendScope, type Pass, type Proof } from './proof.js'
import { readRound } from './round.js'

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
  proof: Pass['proof']
}

export type RelayInfo = { chainId: number; shoal: Address; relayer: Address; feeBps: number }

export function relayRequest(chainId: number, shoal: Address, round: bigint, action: 'claim' | 'refund', to: Address, relayer: Address, fee: bigint, proof: Proof): RelayRequest {
  return { chainId, shoal, round: round.toString(), action, to, relayer, fee: fee.toString(), proof: proofToJson(proof) }
}

/// The fee a relayer with `feeBps` asks for one spend of a round.
export function relayFee(feeBps: number, base: bigint): bigint {
  return (base * BigInt(feeBps)) / 10_000n
}

export class RelayRefused extends Error {}

/// Checks a request and sends it. Used by the relayer service and by the
/// relayer built into the test-network demo; both pay gas and take the fee the
/// proof names. A relayer cannot change where the money goes: the proof would
/// stop verifying.
export async function relay(
  ctx: { publicClient: PublicClient; wallet: WalletClient; shoal: Address; chainId: number; feeBps: number },
  req: RelayRequest,
): Promise<Hash> {
  const me = ctx.wallet.account?.address
  if (!me) throw new RelayRefused('The relayer has no account.')
  if (req === null || typeof req !== 'object') throw new RelayRefused('Bad request.')
  if (req.chainId !== ctx.chainId) throw new RelayRefused('Wrong chain.')
  if (typeof req.shoal !== 'string' || req.shoal.toLowerCase() !== ctx.shoal.toLowerCase()) throw new RelayRefused('Wrong contract.')
  if (req.action !== 'claim' && req.action !== 'refund') throw new RelayRefused('Unknown action.')
  if (typeof req.to !== 'string' || !isAddress(req.to)) throw new RelayRefused('Bad recipient.')
  if (typeof req.relayer !== 'string' || req.relayer.toLowerCase() !== me.toLowerCase()) throw new RelayRefused('The proof names another relayer.')
  if (typeof req.round !== 'string' || !/^\d{1,30}$/.test(req.round)) throw new RelayRefused('Bad round.')
  if (typeof req.fee !== 'string' || !/^\d{1,60}$/.test(req.fee)) throw new RelayRefused('Bad fee.')

  let proof: Proof
  try {
    proof = proofFromJson(req.proof)
  } catch (e) {
    throw new RelayRefused((e as Error).message)
  }
  const id = BigInt(req.round)
  const fee = BigInt(req.fee)
  const round = await readRound(ctx.publicClient, ctx.shoal, id)
  const wanted = req.action === 'claim' ? 'Bought' : 'Failed'
  if (round.state !== wanted) throw new RelayRefused(`The round is ${round.state}; a ${req.action} needs ${wanted}.`)
  const base = req.action === 'claim' ? round.tokensPerTicket : round.ticketSize
  if (fee < relayFee(ctx.feeBps, base)) throw new RelayRefused('The fee is below what this relayer asks.')
  const action = req.action === 'claim' ? ACTION_CLAIM : ACTION_REFUND
  if (proof.message !== messageFor(action, req.to, me, fee)) throw new RelayRefused('The proof does not sign this request.')
  if (proof.scope !== spendScope(ctx.chainId, ctx.shoal, id)) throw new RelayRefused('The proof is for another round.')

  let request
  try {
    ;({ request } = await ctx.publicClient.simulateContract({
      address: ctx.shoal,
      abi: shoalAbi,
      functionName: req.action,
      args: [id, proof, req.to, me, fee],
      account: ctx.wallet.account,
    }))
  } catch (e) {
    const name = (e as { cause?: { data?: { errorName?: string } } }).cause?.data?.errorName
    throw new RelayRefused(name ? `The contract refuses: ${name}.` : 'The contract refuses this request.')
  }
  const hash = await ctx.wallet.writeContract(request as never)
  const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`Transaction ${hash} failed.`)
  return hash
}

/// Talks to a relayer service over HTTP.
export class RelayerClient {
  constructor(private readonly url: string) {}

  async info(): Promise<RelayInfo> {
    const r = await fetch(`${this.url.replace(/\/$/, '')}/info`)
    if (!r.ok) throw new Error(`The relayer answered ${r.status}.`)
    return (await r.json()) as RelayInfo
  }

  async send(req: RelayRequest): Promise<Hash> {
    const r = await fetch(`${this.url.replace(/\/$/, '')}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(req),
    })
    const body = (await r.json().catch(() => ({}))) as { hash?: Hash; error?: string }
    if (!r.ok || !body.hash) throw new Error(body.error ?? `The relayer answered ${r.status}.`)
    return body.hash
  }
}
