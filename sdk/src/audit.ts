import { erc20Abi, type Address, type PublicClient } from 'viem'
import { shoalAbi } from './abi.js'
import { groupOf } from './proof.js'
import { readRound, readRounds, readTickets, readTree, type Round } from './round.js'

export type Check = { name: string; ok: boolean; detail: string }

/// Checks one round against the contract's own rules, using nothing but what
/// anyone can read from the chain.
export async function auditRound(client: PublicClient, shoal: Address, id: bigint): Promise<{ round: Round; checks: Check[] }> {
  const round = await readRound(client, shoal, id)
  const checks: Check[] = []
  if (round.state === 'None') return { round, checks: [{ name: 'The round exists', ok: false, detail: `There is no round ${id}.` }] }

  const [tickets, tree] = await Promise.all([readTickets(client, shoal, id), readTree(client, shoal, id)])

  checks.push({
    name: 'Every ticket is listed',
    ok: tickets.length === round.tickets && tree.size === round.tickets + 1,
    detail: `${tickets.length} tickets listed, ${round.tickets} counted, ${tree.size} leaves with the empty first leaf.`,
  })

  checks.push({
    name: 'No ticket appears twice',
    ok: new Set(tickets).size === tickets.length,
    detail: `${new Set(tickets).size} distinct of ${tickets.length}.`,
  })

  const group = groupOf(tickets)
  checks.push({
    name: 'The tree is the tree of those tickets',
    ok: group.root === tree.root && group.depth === tree.depth,
    detail: `Rebuilt here: root ${short(group.root)}, depth ${group.depth}. On chain: root ${short(tree.root)}, depth ${tree.depth}.`,
  })

  checks.push({
    name: 'The round kept to its ticket limits',
    ok: round.tickets <= round.maxTickets && (!round.bought || round.tickets >= round.minTickets),
    detail: `${round.tickets} tickets; allowed ${round.minTickets} to ${round.maxTickets}.`,
  })

  if (round.bought) {
    checks.push({
      name: 'The buy met the price limit',
      ok: round.tokensPerTicket >= round.minTokensPerTicket,
      detail: `${round.tokensPerTicket} per ticket against a limit of ${round.minTokensPerTicket}.`,
    })
  }

  checks.push({
    name: 'No more tickets were paid out than sold',
    ok: round.spent <= round.tickets,
    detail: `${round.spent} of ${round.tickets} paid out.`,
  })

  // The contract holds every round's money together, so what it owes is added
  // up over all rounds and set against what it holds.
  const all = await readRounds(client, shoal)
  // What is owed, by asset: the native coin, each quote asset, each token.
  const owed = new Map<string, bigint>()
  const add = (asset: string, amount: bigint) => owed.set(asset, (owed.get(asset) ?? 0n) + amount)
  const key = (a: Address | null) => (a ? a.toLowerCase() : 'native')
  for (const r of all) {
    const left = BigInt(r.tickets - r.spent)
    if (r.bought) {
      add(key(r.quote), left * r.backPerTicket)
      add(key(r.token), left * r.tokensPerTicket)
    } else {
      add(key(r.quote), left * r.ticketSize)
    }
  }
  const held = (asset: Address) => client.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [shoal] })
  const [heldNative, heldToken, heldQuote] = await Promise.all([client.getBalance({ address: shoal }), held(round.token), round.quote ? held(round.quote) : Promise.resolve(0n)])
  const owedNative = owed.get('native') ?? 0n
  const owedToken = owed.get(key(round.token)) ?? 0n
  checks.push({
    name: 'The contract holds the coin it owes',
    ok: heldNative >= owedNative,
    detail: `Holds ${heldNative} wei, owes ${owedNative} wei over ${all.length} rounds.`,
  })
  if (round.quote) {
    const owedQuote = owed.get(key(round.quote)) ?? 0n
    checks.push({
      name: 'The contract holds the quote asset it owes',
      ok: heldQuote >= owedQuote,
      detail: `Holds ${heldQuote}, owes ${owedQuote} of the asset this round is paid in.`,
    })
  }
  checks.push({
    name: 'The contract holds the tokens it owes',
    ok: heldToken >= owedToken,
    detail: `Holds ${heldToken}, owes ${owedToken} of this token.`,
  })

  return { round, checks }
}

/// True if a nullifier was used in the round; read straight from the contract.
export async function nullifierUsed(client: PublicClient, shoal: Address, id: bigint, nullifier: bigint): Promise<boolean> {
  return client.readContract({ address: shoal, abi: shoalAbi, functionName: 'nullifierUsed', args: [id, nullifier] })
}

function short(n: bigint): string {
  const s = n.toString()
  return s.length <= 14 ? s : `${s.slice(0, 6)}…${s.slice(-6)}`
}
