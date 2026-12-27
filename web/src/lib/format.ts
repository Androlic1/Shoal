import { formatUnits, isAddress, type Address } from 'viem'

export function short(address: string, head = 6, tail = 4): string {
  return address.length <= head + tail + 2 ? address : `${address.slice(0, head)}…${address.slice(-tail)}`
}

/// A token or coin amount with at most `digits` significant decimals.
export function amount(value: bigint, decimals = 18, digits = 4): string {
  const s = formatUnits(value, decimals)
  const [whole = '0', frac = ''] = s.split('.')
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  if (!frac || /^0*$/.test(frac)) return grouped
  if (whole !== '0') return `${grouped}.${frac.slice(0, Math.min(digits, 2))}`.replace(/\.?0+$/, '')
  const firstNonZero = frac.search(/[1-9]/)
  return `0.${frac.slice(0, firstNonZero + digits)}`.replace(/0+$/, '')
}

export function duration(seconds: number): string {
  if (seconds <= 0) return 'now'
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h ${m}m`
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`
  return `${s}s`
}

/// A length of time in words, for a term of a round: "1 hour", "7 days", "1 day 6 hours".
export function span(seconds: number): string {
  const parts: string[] = []
  const put = (n: number, word: string) => n > 0 && parts.push(`${n} ${word}${n === 1 ? '' : 's'}`)
  put(Math.floor(seconds / 86400), 'day')
  put(Math.floor((seconds % 86400) / 3600), 'hour')
  put(Math.floor((seconds % 3600) / 60), 'minute')
  if (seconds < 3600) put(seconds % 60, 'second')
  return parts.slice(0, 2).join(' ') || 'no time'
}

export function when(timestamp: bigint | number): string {
  return new Date(Number(timestamp) * 1000).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/// A short reason for a failed call, in plain words.
export function reason(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string; cause?: { data?: { errorName?: string; args?: unknown[] }; shortMessage?: string; code?: number }; code?: number; name?: string }
  const name = err?.cause?.data?.errorName
  const known: Record<string, string> = {
    NotAnOpenFourToken: 'OpenFour does not know this token.',
    TokenNotTradable: 'This token is not trading on OpenFour right now.',
    QuoteNotNative: 'This token is not priced in the native coin.',
    BadTimes: 'The times are out of range.',
    BadTicketCount: 'The ticket limits are out of range.',
    BadTicketSize: 'The ticket size and the price limit must be above zero.',
    WrongValue: 'The payment does not match the ticket price.',
    RoundFull: 'The round has no tickets left.',
    WalletLimit: 'This wallet already holds as many tickets as the round allows one wallet.',
    RunnerOnly: 'For its first minutes after the sale only the round\u2019s runner can make the buy. Try again shortly.',
    NotEnoughTickets: 'The round did not reach its smallest number of tickets or wallets. Each wallet can take its tickets back.',
    NoRecipient: 'Name an address to pay to.',
    Reentered: 'The contract refused a call made from inside another of its calls.',
    TooManyTickets: 'One purchase can hold 1 to 32 tickets.',
    NothingBought: 'OpenFour could not meet the price limit.',
    TicketAlreadySpent: 'This ticket was already paid out.',
    NotInvited: 'This round is by invitation only, and this wallet is not on its list.',
    InvitationAlreadyUsed: 'This invitation has already been used by another wallet. An invitation serves one wallet in a round.',
    BadSchedule: 'A share is paid in 1 to 8 parts; several parts need a time between them, and the last must come within a year of the first.',
    NoSuchPart: 'This round has no such part.',
    LeafAlreadyExists: 'One of these is on the list already. Each can be given only once.',
    LeafCannotBeZero: 'An empty value cannot be put on the list.',
    LeafGreaterThanSnarkScalarField: 'One of these is not a valid code.',
    NotInviteOnly: 'This round was opened to all wallets, so it has no list to add to.',
    NotTheOpener: 'Only the wallet that opened the round can add to its list.',
    OpeningRoundAlreadyNamed: 'The opening round of this launch is already named, and it cannot be changed.',
    NotTheOpenersRoundForThisToken: 'Only a round that the launch\u2019s opener made for this token can be its opening round.',
    RoundIsNotSelling: 'Only a round whose tickets are still sold can be named the opening round.',
    OpeningRoundNeedsMoreWallets: 'This round cannot be the opening round: an opening round must need at least 10 different wallets.',
    OpeningRoundWalletShareTooLarge: 'This round cannot be the opening round: no wallet may take more than a tenth of the fewest tickets it buys with.',
    OpeningRoundReleasesTooFast: 'This round cannot be the opening round: an opening round pays shares in at least two parts, the last an hour or more after the buy.',
    OpeningRoundCanBuyAfterTheSeal:
      'This round cannot be the opening round: its buy can still be made after the token has opened to everyone. Open a round whose buy must be made before the seal ends.',
    SealedUntilTheOpeningRound: 'This token is sealed: until its opening round has bought, or its sealed time has run out, OpenFour refuses every other buy and sale.',
    CoreErrTradeRejected: 'OpenFour refused the trade. If the token was launched sealed, only its opening round can buy until the seal ends.',
    CoreErrBudgetNotExecutable:
      'OpenFour found nothing it may buy for this budget. If the token was launched sealed, only its opening round can buy until the seal ends.',
    OpeningRoundInvitesByAddress: 'This round cannot be the opening round: the token is bound to a roster, and its opening round may invite no wallet by address.',
    OpeningRoundIsNotTheRoster:
      'This round cannot be the opening round: the token is bound to a roster, and the round must carry every code the roster has now, in the roster\u2019s order, and no other.',
    OpeningRoundHasNoRoomForTheRoster:
      'This round cannot be the opening round: it has too few tickets for every member of the roster to take what one wallet may. Open a round with more tickets, or a lower limit for one wallet.',
    OpeningRoundSellsTooBriefly: 'This round cannot be the opening round: a round for a roster must sell tickets for at least 10 minutes after it is named, and this one closes sooner.',
    NotTheKeeper: 'Only the keeper of this roster can add members to it.',
    NoSuchRoster: 'There is no roster with this number.',
    BadName: 'A roster\u2019s name is 1 to 64 characters.',
    BadMemberCount: 'A roster takes 1 to 100 codes in one go, and 4,095 in all.',
    BadInviteCount: 'Name between 1 and 300 wallets in one go.',
    TooFewInvited: 'The list names fewer wallets than the round needs to make its buy.',
    ClaimsNotOpen: 'This round keeps its shares for a while after the buy, and that time has not passed yet.',
    NothingToRefund: 'This wallet has nothing to take back in this round: it bought no tickets here, or it was already paid back.',
    InvalidProof: 'The proof was not accepted.',
    FeeTooHigh: 'The relayer fee is over the limit.',
    TransferFailed: 'A transfer failed; the recipient may refuse this token or coin.',
    WrongState: 'The round is not in the right state for this.',
    WrongRoot: 'The round changed while the proof was made. Try again.',
  }
  if (name && known[name]) return known[name]
  if (name) return `The contract refused: ${name}.`
  if (err?.code === 4001 || err?.cause?.code === 4001 || /user rejected|denied/i.test(err?.message ?? '')) return 'You declined the request in your wallet.'
  if (/insufficient funds/i.test(err?.message ?? '')) return 'This wallet does not hold enough coin for the payment and the network fee.'
  return err?.shortMessage ?? err?.cause?.shortMessage ?? err?.message?.split('\n')[0] ?? 'Something went wrong.'
}

/// Reads an address as typed. Mixed-case addresses carry a checksum in their
/// capital letters; one that does not match is most likely a typo.
export function readAddress(text: string): { address: Address | null; error: string | null } {
  const t = text.trim()
  if (t === '') return { address: null, error: null }
  if (!/^0x[0-9a-fA-F]{40}$/.test(t)) return { address: null, error: 'This is not an address.' }
  if (!isAddress(t)) return { address: null, error: 'The capital letters of this address do not match its checksum. Check it for a typo, or paste it in lower case.' }
  return { address: t as Address, error: null }
}
