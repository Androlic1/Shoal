import { erc20Abi, formatUnits, type Address, type PublicClient } from 'viem'
import { shoalAbi } from './abi.js'
import { groupOf } from './proof.js'
import { claimsInAll, partShare, readInvitations, readRound, readRounds, readTickets, readTree, readToken, type Round } from './round.js'

export type Check = { name: string; ok: boolean; detail: string }

/// Checks one round against the contract's own rules, using nothing but what
/// anyone can read from the chain.
export async function auditRound(client: PublicClient, shoal: Address, id: bigint): Promise<{ round: Round; checks: Check[] }> {
  const round = await readRound(client, shoal, id)
  const checks: Check[] = []
  if (round.state === 'None') return { round, checks: [{ name: 'The round exists', ok: false, detail: `There is no round ${id}.` }] }

  const [tickets, tree, token, quote] = await Promise.all([
    readTickets(client, shoal, id),
    readTree(client, shoal, id),
    readToken(client, round.token),
    round.quote ? readToken(client, round.quote) : null,
  ])
  // Amounts as people write them: in whole tokens, with the token's name.
  const inToken = (n: bigint) => `${units(n, token.decimals)} ${token.symbol}`
  const inQuote = (n: bigint) => (quote ? `${units(n, quote.decimals)} ${quote.symbol}` : '')
  const coin = client.chain?.nativeCurrency.symbol ?? 'BNB'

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
      detail: `${inToken(round.tokensPerTicket)} per ticket against a limit of ${inToken(round.minTokensPerTicket)}.`,
    })
  }

  // How many tickets have claimed each part, for every bought round: one part where shares are paid at once.
  const partsSpent = async (r: Round): Promise<number[]> =>
    r.parts <= 1
      ? [r.spent]
      : Promise.all(Array.from({ length: r.parts }, (_, part) => client.readContract({ address: shoal, abi: shoalAbi, functionName: 'partSpent', args: [r.id, part] })))

  if (round.bought && round.parts > 1) {
    const claimed = await partsSpent(round)
    const sum = claimed.reduce((a, b) => a + b, 0)
    checks.push({
      name: 'No part was paid to more tickets than were sold',
      ok: claimed.every((n) => n <= round.tickets) && sum === round.spent && round.spent <= claimsInAll(round),
      detail: `${round.parts} parts, ${round.tickets} tickets: ${claimed.join(', ')} claimed by part; ${round.spent} of ${claimsInAll(round)} claims in all.`,
    })
    const whole = Array.from({ length: round.parts }, (_, part) => partShare(round, part)).reduce((a, b) => ({ tokens: a.tokens + b.tokens, back: a.back + b.back }))
    checks.push({
      name: "The parts add up to a ticket's whole share",
      ok: whole.tokens === round.tokensPerTicket && whole.back === round.backPerTicket,
      detail: `${round.parts} parts of ${inToken(partShare(round, 0).tokens)}, the last ${inToken(partShare(round, round.parts - 1).tokens)}: ${inToken(whole.tokens)} per ticket.`,
    })
  } else {
    checks.push({
      name: 'No more tickets were paid out than sold',
      ok: round.spent <= round.tickets,
      detail: `${round.spent} of ${round.tickets} paid out.`,
    })
  }

  if (round.invitations > 0) {
    const [codes, inviteTree] = await Promise.all([
      readInvitations(client, shoal, id),
      client.readContract({ address: shoal, abi: shoalAbi, functionName: 'invitationTreeOf', args: [id] }),
    ])
    const rebuilt = groupOf(codes)
    checks.push({
      name: 'The private invitations are the published list',
      ok: codes.length === round.invitations && new Set(codes).size === codes.length && rebuilt.root === inviteTree[0] && Number(inviteTree[2]) === codes.length + 1,
      detail: `${codes.length} invitations listed, ${round.invitations} counted; tree rebuilt here: root ${short(rebuilt.root)}, on chain ${short(inviteTree[0])}.`,
    })
  }

  // The contract holds every round's money together, so what it owes is added
  // up over all rounds and set against what it holds.
  const all = await readRounds(client, shoal)
  // What is owed, by asset: the native coin, each quote asset, each token.
  const owed = new Map<string, bigint>()
  const add = (asset: string, amount: bigint) => owed.set(asset, (owed.get(asset) ?? 0n) + amount)
  const key = (a: Address | null) => (a ? a.toLowerCase() : 'native')
  for (const r of all) {
    if (r.bought) {
      // Part by part: the tickets that have yet to claim it, times what it pays.
      const claimed = await partsSpent(r)
      claimed.forEach((n, part) => {
        const left = BigInt(r.tickets - n)
        const each = partShare(r, part)
        add(key(r.quote), left * each.back)
        add(key(r.token), left * each.tokens)
      })
    } else {
      add(key(r.quote), BigInt(r.tickets - r.spent) * r.ticketSize)
    }
  }
  const held = (asset: Address) => client.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [shoal] })
  const [heldNative, heldToken, heldQuote] = await Promise.all([client.getBalance({ address: shoal }), held(round.token), round.quote ? held(round.quote) : Promise.resolve(0n)])
  const owedNative = owed.get('native') ?? 0n
  const owedToken = owed.get(key(round.token)) ?? 0n
  checks.push({
    name: 'The contract holds the coin it owes',
    ok: heldNative >= owedNative,
    detail: `Holds ${units(heldNative, 18)} ${coin}, owes ${units(owedNative, 18)} ${coin} over ${all.length} round${all.length === 1 ? '' : 's'}.`,
  })
  if (round.quote) {
    const owedQuote = owed.get(key(round.quote)) ?? 0n
    checks.push({
      name: 'The contract holds the quote asset it owes',
      ok: heldQuote >= owedQuote,
      detail: `Holds ${inQuote(heldQuote)}, owes ${inQuote(owedQuote)}, the asset this round is paid in.`,
    })
  }
  checks.push({
    name: 'The contract holds the tokens it owes',
    ok: heldToken >= owedToken,
    detail: `Holds ${inToken(heldToken)}, owes ${inToken(owedToken)}.`,
  })

  return { round, checks }
}

/// True if a nullifier was used in the round; read straight from the contract.
export async function nullifierUsed(client: PublicClient, shoal: Address, id: bigint, nullifier: bigint): Promise<boolean> {
  return client.readContract({ address: shoal, abi: shoalAbi, functionName: 'nullifierUsed', args: [id, nullifier] })
}

/// An amount in whole units, with thousands set apart and at most six decimals; cut, never rounded up.
/// An amount too small for six decimals keeps its first four digits that are not zero.
export function units(value: bigint, decimals: number): string {
  const [whole = '0', frac = ''] = formatUnits(value, decimals).split('.')
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const first = frac.search(/[1-9]/)
  if (first < 0) return grouped
  const kept = (whole !== '0' || first < 6 ? frac.slice(0, 6) : frac.slice(0, first + 4)).replace(/0+$/, '')
  return kept ? `${grouped}.${kept}` : grouped
}

function short(n: bigint): string {
  const s = n.toString()
  return s.length <= 14 ? s : `${s.slice(0, 6)}…${s.slice(-6)}`
}
