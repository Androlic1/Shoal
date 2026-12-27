import { parseUnits, type Address, type WalletClient } from 'viem'
import * as actions from '../../../sdk/src/actions'
import { estimateOpeningBuy, readLaunch } from '../../../sdk/src/launch'
import { estimateBuy, readSealedLaunch } from '../../../sdk/src/openfour'
import { rosterInvitations } from '../../../sdk/src/rosters'
import { readToken } from '../../../sdk/src/round'
import { network } from '../config'
import { publicClient } from './chain'
import { amount, span } from './format'
import { BUY_TIME, limitFrom, readTerms, type RoundTerms, type Sent } from './launchFlow'

const scope = `${network.chainId}.${network.shoal.toLowerCase()}`

/// The transactions of a launch made in this browser, kept so that the guide
/// can link them after a reload. What step the launch is at is read from the
/// chain, never from here.
const sentKey = (token: string) => `shoal.launch.${scope}.${token.toLowerCase()}`
export function loadSent(token: string): Sent {
  try {
    return JSON.parse(localStorage.getItem(sentKey(token)) ?? '{}') as Sent
  } catch {
    return {}
  }
}
export function saveSent(token: string, patch: Sent): Sent {
  const next = { ...loadSent(token), ...patch }
  try {
    localStorage.setItem(sentKey(token), JSON.stringify(next))
  } catch {
    // Without storage the links are there for as long as the page is open.
  }
  return next
}

/// The tokens created from this browser, newest first, so that a launch can be picked up without its address at hand.
export type Started = { token: Address; symbol: string; opener: Address }
const startedKey = `shoal.launches.${scope}`
export function loadStarted(): Started[] {
  try {
    const all = JSON.parse(localStorage.getItem(startedKey) ?? '[]') as Started[]
    return Array.isArray(all) ? all.filter((s) => /^0x[0-9a-fA-F]{40}$/.test(s?.token)) : []
  } catch {
    return []
  }
}
export function addStarted(s: Started): void {
  try {
    localStorage.setItem(startedKey, JSON.stringify([s, ...loadStarted()].slice(0, 20)))
  } catch {
    // The address is in the page's own link from here on.
  }
}

/// The terms chosen for a launch's opening round, kept from the moment its
/// token is created until the round is named, so that a launch that stopped
/// part-way can be continued on one button. They are in memory for as long as
/// the page is open, and in the browser's storage across a reload.
const chosen = new Map<string, RoundTerms>()
const termsKey = (token: string) => `shoal.launch-terms.${scope}.${token.toLowerCase()}`
export function saveTerms(token: string, terms: RoundTerms): void {
  chosen.set(token.toLowerCase(), terms)
  try {
    localStorage.setItem(termsKey(token), JSON.stringify(terms))
  } catch {
    // Kept in memory only.
  }
}
export function loadTerms(token: string): RoundTerms | null {
  const kept = chosen.get(token.toLowerCase())
  if (kept) return kept
  try {
    return readTerms(localStorage.getItem(termsKey(token)))
  } catch {
    return null
  }
}
export function dropTerms(token: string): void {
  chosen.delete(token.toLowerCase())
  try {
    localStorage.removeItem(termsKey(token))
  } catch {
    // Nothing was kept there.
  }
}

/// The terms in plain sentences, to be read before the button that fixes them. `members` is how many members the
/// terms' roster has now, where the round is for a roster and that is known.
export function termsInWords(t: RoundTerms, members?: number): string[] {
  const tickets = (n: number) => `${n} ticket${n === 1 ? '' : 's'}`
  const listed = [
    t.invited.length > 0 && `${t.invited.length} wallet${t.invited.length === 1 ? '' : 's'}`,
    t.invitations.length > 0 && `${t.invitations.length} private code${t.invitations.length === 1 ? '' : 's'}`,
  ].filter(Boolean)
  const who =
    t.roster !== undefined
      ? `Only the ${members !== undefined ? `${members} ` : ''}members of roster ${t.roster} can take tickets`
      : listed.length > 0
        ? `Only the ${listed.join(' and ')} you invited can take tickets`
        : 'Any wallet can take tickets'
  const needs = t.minWallets > 0 ? `at least ${t.minWallets} different wallets take ${tickets(t.minTickets)} or more` : `${tickets(t.minTickets)} or more are taken`
  const cap = t.maxPerWallet > 0 ? `at most ${tickets(t.maxPerWallet)} per wallet` : 'no limit per wallet'
  const release = t.parts > 1 ? `Shares are released in ${t.parts} parts, ${span(t.partInterval)} apart` : 'Shares are released in one part'
  const claims = t.claimDelay > 0 ? `claims open ${span(t.claimDelay)} after the buy` : 'claims open right after the buy'
  return [
    `A ticket costs ${amount(BigInt(t.size), 18, 6)} ${network.currency}. Tickets are sold for ${span(t.sale)}; then anyone has ${span(BUY_TIME)} to make the buy.`,
    `${who}, ${cap}, ${tickets(t.maxTickets)} in all. The round buys only if ${needs}; otherwise every ticket is paid back.`,
    `${release}, and ${claims}.`,
  ]
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
/// Asks again for a short while: a node may answer from a block behind the one a transaction just landed in.
async function soon<T>(ask: () => Promise<T | null>, tries = 6): Promise<T | null> {
  for (let i = 0; ; i++) {
    const got = await ask()
    if (got !== null || i + 1 >= tries) return got
    await pause(1500)
  }
}

/// Opens the launch's round with the terms chosen before the token existed.
/// The price limit is resolved here: the one typed, or the chosen percentage
/// under OpenFour's price for one ticket when every ticket is taken. A sealed
/// token gives no price to anyone, so it is asked as if the seal were over.
export async function openChosenRound(wallet: WalletClient, token: Address, t: RoundTerms): Promise<{ hash: string; id: bigint }> {
  const sealed = await soon(() => readSealedLaunch(publicClient, network.registry, token, network.shoal))
  if (!sealed) throw new Error('The network does not show the new token yet. Try again in a moment.')
  const size = BigInt(t.size)
  const budget = size * BigInt(t.maxTickets)
  let typed: bigint | null = null
  if (t.limitText.trim() !== '') {
    const info = await readToken(publicClient, token)
    try {
      typed = parseUnits(t.limitText.trim(), info.decimals)
    } catch {
      throw new Error('The price limit that was typed is not a number.')
    }
  }
  const quote =
    typed !== null
      ? null
      : await soon(
          async () =>
            (await estimateBuy(publicClient, network.registry, token, budget, network.shoal)) ?? (await estimateOpeningBuy(publicClient, network.registry, token, sealed, budget, network.shoal)),
          3,
        )
  const limit = limitFrom(quote === null ? null : quote / BigInt(t.maxTickets), t.slip, typed)
  if (!limit) throw new Error('OpenFour gives no price for a round of this size. Change the ticket size, or set the price limit by hand.')
  const commitEnd = (await publicClient.getBlock()).timestamp + BigInt(t.sale)
  const executeEnd = commitEnd + BigInt(BUY_TIME)
  if (executeEnd > sealed.sealedUntil) throw new Error('The sale would not close, and the buy be made, before the token stops being sealed. Pick a shorter sale.')
  // A token bound to a roster takes only a round that carries the roster's codes, in the roster's order, and no wallet by address.
  // The chain says which roster; the list is read now, so it is the roster's whole list of this moment.
  const bound = sealed.roster !== 0n && sealed.rosters ? await rosterInvitations(publicClient, sealed.rosters, sealed.roster, t.minWallets) : null
  if (!bound && t.roster !== undefined) throw new Error(`The terms were chosen for roster ${t.roster}, and this token is bound to none.`)
  return actions.createRound(
    { publicClient, wallet, shoal: network.shoal },
    {
      token,
      ticketSize: size,
      minTokensPerTicket: limit,
      minTickets: t.minTickets,
      maxTickets: t.maxTickets,
      commitEnd,
      executeEnd,
      maxPerWallet: t.maxPerWallet,
      minWallets: t.minWallets,
      ...(t.runner ? { runner: t.runner } : {}),
      claimDelay: t.claimDelay,
      parts: t.parts,
      partInterval: t.parts > 1 ? t.partInterval : 0,
      invited: bound ? [] : t.invited,
      invitations: bound ? bound.invitations : t.invitations.map((c) => BigInt(c)),
    },
  )
}

/// Names a round as the opening round of its token. A round the token's
/// module would refuse is not sent to it: the rule it breaks is said instead.
export async function nameChosenRound(wallet: WalletClient, token: Address, id: bigint): Promise<string> {
  const launch = await soon(async () => {
    const l = await readLaunch(publicClient, network.registry, network.shoal, token)
    return l && (l.candidate?.id === id || l.unfit?.round.id === id || l.opening?.id === id) ? l : null
  })
  const seen = launch ?? (await readLaunch(publicClient, network.registry, network.shoal, token))
  if (!seen) throw new Error('This token is not a sealed launch of this Shoal contract.')
  if (seen.unfit?.round.id === id) throw new Error(`Round ${id} cannot be the opening round. ${seen.unfit.why}`)
  return actions.nameOpeningRound({ publicClient, wallet, shoal: network.shoal }, seen.sealed.module, id)
}
