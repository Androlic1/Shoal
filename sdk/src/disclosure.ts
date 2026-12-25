import { isAddress, zeroAddress, type Address, type Hex, type PublicClient } from 'viem'
import { shoalAbi } from './abi.js'
import { identityFromSeed, ticketSeed, type Vault } from './keys.js'
import { spendNullifier } from './proof.js'
import { readRound, readTickets, type Round } from './round.js'

/// A holder's own statement about one ticket: "this ticket was mine". It
/// opens exactly one ticket. Whoever reads it can see, from the contract,
/// which wallet paid for that ticket and which address its payout went to,
/// and learns nothing about any other ticket, even of the same wallet.
///
/// It is for tickets claimed in full. Where a round pays shares in parts, the
/// disclosure shows where every part went, and so that those addresses belong
/// to one holder. A round that failed pays each wallet back to
/// itself in the open, so there is nothing there for a disclosure to show.
///
/// It holds the ticket's secret. That is harmless for the payout, which is
/// already made, but the reader could make backer passes from that ticket,
/// so a disclosure is for an auditor or an accountant, not for a public post.
export type Disclosure = {
  kind: 'shoal-disclosure'
  version: 1
  chainId: number
  shoal: Address
  round: string
  ticketSecret: Hex
  /// Free text from the holder, e.g. who it is for. Not verified.
  note: string
}

export type DisclosureResult = {
  round: bigint
  state: Round['state']
  /// The ticket's place in the round.
  index: number
  /// The wallet that paid for it.
  payer: Address
  /// The address its share of the tokens went to; the first part's, where shares come in parts.
  paidTo: Address
  /// Where each part of its share went, in order. One address for a round that pays in one part.
  parts: Address[]
}

/// Opens one claimed ticket of the vault. Refuses a ticket that is not claimed
/// yet, or not in all its parts: its secret would let the reader take what is
/// left. With `payouts` (see readPayouts) nothing is asked of the node about
/// this one ticket; `parts` is the round's number of parts, one if left out.
/// Without `payouts` it is read from the contract.
export async function disclose(
  client: PublicClient,
  chainId: number,
  shoal: Address,
  vault: Pick<Vault, 'master'>,
  round: bigint,
  n: number,
  note = '',
  payouts?: ReadonlyMap<bigint, Address>,
  parts?: number,
): Promise<Disclosure> {
  const seed = ticketSeed(vault, round, n)
  const identity = identityFromSeed(seed)
  const count = parts ?? (payouts ? 1 : (await readRound(client, shoal, round)).parts)
  for (let part = 0; part < Math.max(count, 1); part++) {
    const nullifier = spendNullifier(identity, chainId, shoal, round, part)
    const paidTo = payouts
      ? (payouts.get(nullifier) ?? zeroAddress)
      : await client.readContract({ address: shoal, abi: shoalAbi, functionName: 'paidTo', args: [round, nullifier] })
    if (paidTo === zeroAddress)
      throw new Error(
        count > 1
          ? 'This ticket is not claimed in all its parts yet. Disclosing it would hand what is left to the reader.'
          : 'This ticket is not claimed yet. Disclosing it would hand its share to the reader.',
      )
  }
  return { kind: 'shoal-disclosure', version: 1, chainId, shoal, round: round.toString(), ticketSecret: seed, note: note.slice(0, 200) }
}

export function parseDisclosure(text: string): Disclosure {
  let o: unknown
  try {
    o = JSON.parse(text)
  } catch {
    throw new Error('This is not a Shoal disclosure.')
  }
  const d = o as Partial<Disclosure> | null
  if (
    d === null ||
    typeof d !== 'object' ||
    d.kind !== 'shoal-disclosure' ||
    d.version !== 1 ||
    typeof d.chainId !== 'number' ||
    typeof d.shoal !== 'string' ||
    !isAddress(d.shoal) ||
    typeof d.round !== 'string' ||
    !/^\d{1,30}$/.test(d.round) ||
    typeof d.ticketSecret !== 'string' ||
    !/^0x[0-9a-fA-F]{64}$/.test(d.ticketSecret) ||
    (d.note !== undefined && typeof d.note !== 'string')
  ) {
    throw new Error('This is not a Shoal disclosure.')
  }
  return { kind: 'shoal-disclosure', version: 1, chainId: d.chainId, shoal: d.shoal, round: d.round, ticketSecret: d.ticketSecret as Hex, note: (d.note ?? '').slice(0, 200) }
}

/// Checks a disclosure against the contract. Everything in the result is read
/// from the chain; the disclosure only says which ticket to look at.
export async function checkDisclosure(client: PublicClient, chainId: number, shoal: Address, d: Disclosure): Promise<DisclosureResult> {
  if (d.chainId !== chainId || d.shoal.toLowerCase() !== shoal.toLowerCase()) throw new Error('This disclosure is for another network or contract.')
  const id = BigInt(d.round)
  const identity = identityFromSeed(d.ticketSecret)
  const [round, tickets] = await Promise.all([readRound(client, shoal, id), readTickets(client, shoal, id)])
  const index = tickets.indexOf(identity.commitment)
  if (index < 0) throw new Error(`Round ${id} has no such ticket.`)
  if (round.state === 'Failed') throw new Error(`Round ${id} failed. Its tickets are paid back to the wallets that bought them, which is public already.`)
  const [payer, ...parts] = await Promise.all([
    client.readContract({ address: shoal, abi: shoalAbi, functionName: 'payerOf', args: [id, BigInt(index)] }),
    ...Array.from({ length: Math.max(round.parts, 1) }, (_, part) =>
      client.readContract({ address: shoal, abi: shoalAbi, functionName: 'paidTo', args: [id, spendNullifier(identity, chainId, shoal, id, part)] }),
    ),
  ])
  if (parts.some((to) => to === zeroAddress))
    throw new Error(round.parts > 1 ? 'This ticket is in the round but has not been claimed in all its parts.' : 'This ticket is in the round but has not been claimed.')
  return { round: id, state: round.state, index, payer, paidTo: parts[0]!, parts }
}
