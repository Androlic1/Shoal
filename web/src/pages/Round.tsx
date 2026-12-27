import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { erc20Abi, type Address } from 'viem'
import { auditRound, type Check } from '../../../sdk/src/audit'
import { shoalAbi } from '../../../sdk/src/abi'
import * as actions from '../../../sdk/src/actions'
import { ACTION_CLAIM, MAX_TICKETS_PER_CALL, RUNNER_TIME } from '../../../sdk/src/constants'
import { findTickets, identityFromSeed, invitationCode, invitationIdentity, nextCommitments, parseInvitationCodes, type OwnedTicket, type Vault } from '../../../sdk/src/keys'
import { estimateOpeningBuy } from '../../../sdk/src/launch'
import { estimateBuy, openingRuleBroken, readSealedLaunch, type SealedLaunch } from '../../../sdk/src/openfour'
import { invitationNullifier, proveInvitation, proveSpend, spendNullifier } from '../../../sdk/src/proof'
import { MAX_HOLD_AHEAD, relayRequest, type Held, type RelayInfo, type RelayQuote } from '../../../sdk/src/relay'
import { claimsInAll, invitationUsedBy, isInvited, partOpensAt, partShare, parseWallets, readInvitations, readPayouts, ticketsBoughtBy } from '../../../sdk/src/round'
import { clueText, observe, type Clue, type Observation } from '../../../sdk/src/observer'
import { WalletModal } from '../components/Header'
import { Addr, Busy, Copy, StatePill, TokenBadge, Tx, useToast } from '../components/ui'
import { ARTIFACTS, network } from '../config'
import { publicClient } from '../lib/chain'
import { amount, duration, readAddress, reason, short, span, when } from '../lib/format'
import { liveState, useNow, useRound, type RoundView } from '../lib/hooks'
import { useRosterBinding } from '../lib/rosters'
import { getRelayer } from '../lib/relayer'
import { download, listFresh, makeFresh, obtainVault, useVault, type Fresh } from '../lib/vault'
import { useWallet, type Session } from '../lib/wallet'

export function RoundPage({ id }: { id: bigint }) {
  const { data, error, reload } = useRound(id)
  const now = useNow()
  if (error && !data) return <div className="note bad">The network did not answer: {error}</div>
  if (!data) return <div className="empty">Reading round {id.toString()}…</div>
  const { round, tickets } = data
  if (round.state === 'None') {
    return (
      <div className="card center stack">
        <h2>There is no round {id.toString()}</h2>
        <div>
          <a className="btn" href="#/">
            Back to the rounds
          </a>
        </div>
      </div>
    )
  }
  const state = liveState(round, now)
  const pot = round.ticketSize * BigInt(round.tickets)
  const sym = round.tokenInfo.symbol
  return (
    <div className="stack-l">
      <div className="row between">
        <a href="#/" className="muted small">
          ← All rounds
        </a>
        <span className="muted small">Round {id.toString()}</span>
      </div>

      <div className="card stack">
        <div className="row between">
          <TokenBadge symbol={sym} name={round.tokenInfo.name} address={round.token} />
          <StatePill state={state} />
        </div>
        <div className="kv">
          <div>
            <span>Ticket</span>
            <b className="num">
              {amount(round.ticketSize, round.pay.decimals)} {round.pay.symbol}
            </b>
          </div>
          <div>
            <span>Tickets sold</span>
            <b className="num" data-testid="tickets-sold">
              {round.tickets}
            </b>
          </div>
          <div>
            <span>Pot</span>
            <b className="num">
              {amount(pot, round.pay.decimals)} {round.pay.symbol}
            </b>
          </div>
          <div>
            <span>{state === 'Open' ? 'Closes in' : state === 'Ready' ? 'Buy within' : 'Closed'}</span>
            <b className="num">
              {state === 'Open' ? duration(Number(round.commitEnd) - now) : state === 'Ready' ? duration(Number(round.executeEnd) - now) : when(round.commitEnd)}
            </b>
          </div>
          {round.bought && (
            <>
              <div>
                <span>Each ticket got</span>
                <b className="num" data-testid="share">
                  {amount(round.tokensPerTicket, round.tokenInfo.decimals)} {sym}
                </b>
              </div>
            </>
          )}
        </div>
        {/* Who may take tickets is the first thing to know of a roster round: shown whether or not the terms are folded. */}
        <RosterLine round={round} state={state} />
        {(state === 'Open' || state === 'Ready') && (
          <div>
            <div className="bar" title={`${round.minTickets} tickets are needed for the buy`}>
              <i style={{ width: `${Math.min(100, (round.tickets / round.maxTickets) * 100)}%` }} />
              <em style={{ left: `${Math.min(100, (round.minTickets / round.maxTickets) * 100)}%` }} />
            </div>
            <div className="row between small muted" style={{ marginTop: 6 }}>
              <span>
                Needs {round.minTickets} tickets{round.tickets >= round.minTickets ? ' (reached)' : `, ${round.minTickets - round.tickets} to go`}
                {round.minWallets > 0 && (
                  <span data-testid="wallet-floor">
                    {' '}
                    from at least {round.minWallets} wallets ({round.wallets} so far)
                  </span>
                )}
              </span>
              <span>Room for {round.maxTickets}</span>
            </div>
          </div>
        )}
        {/* Before the buy the terms are what a buyer decides on, so they stand open; after it they are a record, kept one press away. */}
        <Terms open={state !== 'Bought' && state !== 'Failed'}>
          {round.bought && round.spent < claimsInAll(round) && (
            <p className="small muted" data-testid="claims-note">
              {round.parts > 1 ? `Each of the ${round.tickets} tickets is paid in ${round.parts} parts, ${claimsInAll(round)} claims in all. ` : ''}
              The {claimsInAll(round) - round.spent} not claimed yet {claimsInAll(round) - round.spent === 1 ? 'is' : 'are'} held by the contract for{' '}
              {claimsInAll(round) - round.spent === 1 ? 'its' : 'their'} ticket
              {claimsInAll(round) - round.spent === 1 ? '' : 's'}: a share waits until its holder claims it, and never expires.
            </p>
          )}
          <p className="small muted">
            Price limit: the buy is made only if each ticket gets at least{' '}
            <b className="num" style={{ color: 'var(--text)' }}>
              {amount(round.minTokensPerTicket, round.tokenInfo.decimals)} {sym}
            </b>
            . Otherwise every ticket is paid back in full. Token <Addr address={round.token} />.
          </p>
          {(state === 'Bought' || state === 'Failed') && round.wallets > 0 && (
            <p className="small muted" data-testid="wallet-count">
              {round.wallets} wallet{round.wallets === 1 ? '' : 's'} took this round's {round.tickets} ticket{round.tickets === 1 ? '' : 's'}
              {round.minWallets > 0 ? `; it would not have bought with fewer than ${round.minWallets} wallets.` : '.'}
            </p>
          )}
          {round.invited > 0 && round.invitations === 0 && (
            <p className="small muted" data-testid="invited-line">
              Invited wallets only: {round.invited} invited{state === 'Open' ? '; the opener can add wallets, and cannot take one off.' : '.'}
            </p>
          )}
          {round.invitations > 0 && (
            <p className="small muted" data-testid="invitations-line">
              By invitation only: {round.invitations} private invitation{round.invitations === 1 ? '' : 's'}
              {round.invited > 0 ? ` and ${round.invited} wallet${round.invited === 1 ? '' : 's'} named by address` : ''}. A private invitation names no wallet; the chain shows
              that an invited person paid, not which invitation it was.
            </p>
          )}
          {round.parts > 1 && (
            <p className="small muted" data-testid="parts-line">
              Shares are paid in {round.parts} equal parts, one every {span(round.partInterval)}
              {round.bought
                ? `: the first ${now >= Number(round.claimsOpenAt) ? 'since' : 'from'} ${when(round.claimsOpenAt)}, the last from ${when(partOpensAt(round, round.parts - 1))}.`
                : `, the first ${round.claimDelay > 0 ? `${span(round.claimDelay)} after the buy` : 'right after the buy'}.`}{' '}
              Each part can go to an address of its own.
            </p>
          )}
          {round.runner && (
            <p className="small muted" data-testid="runner-line">
              For five minutes after the sale closes only this round's runner, <Addr address={round.runner} />, may make the buy; after that, anyone.
            </p>
          )}
        </Terms>
        {round.claimDelay > 0 && (
          <p className="small muted" data-testid="claim-delay-line">
            {round.bought
              ? now >= Number(round.claimsOpenAt)
                ? `Claims opened ${when(round.claimsOpenAt)}, ${span(round.claimDelay)} after the buy.`
                : `Claims open in ${duration(Number(round.claimsOpenAt) - now)}, at ${when(round.claimsOpenAt)}.`
              : `Claims open ${span(round.claimDelay)} after the buy.`}
          </p>
        )}
        <SealedNote round={round} state={state} />
        {((state === 'Open' && round.invitations > 0) || state === 'Bought') && (
          <div className="also" data-testid="also">
            {state === 'Open' && round.invitations > 0 && (
              <a href="#/invite" data-testid="also-invite">
                Invited privately? Get your code
              </a>
            )}
            {state === 'Bought' && (
              <>
                <a href={`#/pass/${id}`} data-testid="also-pass">
                  Prove you backed this round
                </a>
                <a href={`#/disclose/${id}`} data-testid="also-disclose">
                  Disclose a ticket
                </a>
              </>
            )}
          </div>
        )}
      </div>

      <div className="grid-2">
        <div className="stack-l">
          {state === 'Open' && <BuyPanel round={round} tickets={tickets} reload={reload} />}
          {state === 'Open' && (round.invited > 0 || round.invitations > 0) && <InvitePanel round={round} reload={reload} />}
          {state === 'Ready' && <RunPanel round={round} reload={reload} />}
          {state === 'Bought' && <SpendPanel round={round} tickets={tickets} reload={reload} />}
          {state === 'Failed' && <RefundPanel round={round} reload={reload} />}
          {(state === 'Open' || state === 'Ready') && <MyTickets round={round} tickets={tickets} />}
        </div>
        <div className="stack-l">
          <PrivacyPanel round={round} state={state} />
          <AuditPanel id={id} />
        </div>
      </div>
    </div>
  )
}

// ------------------------------------------------------------ shared bits

/// The round's terms. Shown in full while they can still decide a purchase, folded once the round has bought or failed.
function Terms(props: { open: boolean; children: ReactNode }) {
  if (props.open) return <>{props.children}</>
  return (
    <details className="more" data-testid="terms">
      <summary>The round's terms</summary>
      {props.children}
    </details>
  )
}

/// Shown when the round is the opening round, or a round that can still be named one, of a token bound to a
/// roster: whose members the tickets are for, and whether the round's list is still the roster's.
function RosterLine({ round, state }: { round: RoundView; state: RoundView['state'] }) {
  const binding = useRosterBinding(round)
  if (!binding) return null
  const { roster, opening, broken } = binding
  const over = state === 'Bought' || state === 'Failed'
  // The round lists the roster as it was when the round was opened; the roster may have grown since.
  const count = broken === null ? round.invitations : roster.size
  return (
    <>
      <p className="small muted" data-testid="roster-line">
        Tickets {over ? 'were' : 'are'} for the {count} member{count === 1 ? '' : 's'} of{' '}
        <a href={`#/roster/${roster.id}`} data-testid="roster-link">
          roster {roster.id.toString()}
        </a>{' '}
        ({roster.name}), kept by <Addr address={roster.keeper} />. The token fixed this when it was created; its opener cannot add anyone.
      </p>
      {broken !== null && !round.bought && (
        <div className="note warn" data-testid="roster-broken">
          {opening ? `${broken} The token will not let this round buy, and every ticket will be paid back.` : `${broken} The token will not take this round as its opening round.`}
        </div>
      )}
    </>
  )
}

/// Shown when the token was launched with the SealedOpening module: nobody can
/// buy it on OpenFour before the one round its opener named does.
function SealedNote({ round, state }: { round: RoundView; state: RoundView['state'] }) {
  const [sealed, setSealed] = useState<SealedLaunch | null>(null)
  /// How many tickets of this round the launch's opener took from its own wallet. Public, like every purchase.
  const [openerTook, setOpenerTook] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [tick, setTick] = useState(0)
  const { session } = useWallet()
  const toast = useToast()
  const now = useNow()
  useEffect(() => {
    let live = true
    void readSealedLaunch(publicClient, network.registry, round.token, network.shoal).then((s) => live && setSealed(s))
    return () => {
      live = false
    }
  }, [round.token, tick])
  // For a token bound to a roster: whether this round carries the roster's list, which the token asks of the round it names.
  const binding = useRosterBinding(round)
  const openerOfLaunch = sealed && sealed.openingRound === round.id ? sealed.opener : null
  useEffect(() => {
    setOpenerTook(null)
    if (!openerOfLaunch) return
    let live = true
    publicClient.readContract({ address: network.shoal, abi: shoalAbi, functionName: 'boughtBy', args: [round.id, openerOfLaunch] }).then(
      (n) => live && setOpenerTook(Number(n)),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [openerOfLaunch, round.id, round.tickets])
  if (!sealed) return null
  // The rules on wallets and shares, and for a token whose module has it, the rule on time.
  const broken = openingRuleBroken(round, sealed.endRule ? sealed.sealedUntil : undefined)
  // Whether the round's buy must be made before the seal ends. A token made before the module had that rule may have named a round that can buy later.
  const endsInside = round.executeEnd <= sealed.sealedUntil
  const symbol = round.tokenInfo.symbol
  const over = now >= Number(sealed.sealedUntil)
  const named = sealed.openingRound !== 0n
  const opening = named && sealed.openingRound === round.id
  const byOpener = sealed.opener.toLowerCase() === round.creator.toLowerCase()
  const couldName = !named && byOpener && state === 'Open' && !over && session?.address.toLowerCase() === sealed.opener.toLowerCase()
  // The token's module refuses a round whose terms do not meet its rules; the page says so and offers no button.
  // Until that is read, the page neither offers the button nor says the round is unfit.
  const listUnread = sealed.roster !== 0n && !binding
  const unfit = couldName && !listUnread && ((sealed.rules && broken !== null) || (binding !== null && binding.broken !== null))
  const mayName = couldName && !unfit && !listUnread
  const name = async () => {
    if (!session) return
    setBusy(true)
    try {
      const hash = await actions.nameOpeningRound({ publicClient, wallet: session.wallet, shoal: network.shoal }, sealed.module, round.id)
      toast({ kind: 'good', text: `Round ${round.id} is now the opening round of ${symbol}.`, hash })
      setTick((t) => t + 1)
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
    }
  }
  const until = when(sealed.sealedUntil)
  const text = opening
    ? round.bought
      ? `${symbol} was launched sealed, and this round made its first buy.`
      : !over && (state === 'Open' || state === 'Ready')
        ? `This is the opening round of ${symbol}, named on chain for good. Until it buys, or until ${until}, OpenFour refuses every other buy.`
        : state === 'Failed'
          ? `This was the opening round of ${symbol} and it did not buy. No other round takes its place: the token ${over ? 'opened' : 'opens'} to everyone on ${until}.`
          : `This was the opening round of ${symbol}. The seal ended on ${until}.`
    : named
      ? `The first buy of ${symbol} belongs to round ${sealed.openingRound} alone. This round ${sealed.opened || over ? 'buys like any other now that trading is open' : `cannot buy until that one has, or until ${until}`}.`
      : over
        ? `${symbol} was launched sealed and no opening round was named. The seal ended on ${until}.`
        : `${symbol} was launched sealed and no opening round is named yet. Until one is, no round can buy, this one included; the token opens to everyone on ${until}.`
  return (
    <div className="note" data-testid="sealed-launch">
      <b>Sealed launch.</b> {text}
      {named && !opening && (
        <>
          {' '}
          <a href={`#/round/${sealed.openingRound}`} data-testid="sealed-opening-link">
            Round {sealed.openingRound.toString()}
          </a>
        </>
      )}
      {opening && state !== 'Failed' && (
        <div className="small" style={{ marginTop: 6 }} data-testid="opening-holders">
          Who paid for tickets is public: {round.wallets} wallet{round.wallets === 1 ? '' : 's'}
          {state === 'Open' ? ' so far' : ''}
          {round.maxPerWallet > 0 ? `, at most ${round.maxPerWallet} ticket${round.maxPerWallet === 1 ? '' : 's'} each` : ''}
          {openerTook !== null ? `; the opener's own wallet took ${openerTook} of ${round.tickets}` : ''}.{' '}
          {broken === null
            ? `The round buys only with ${round.minWallets} wallets or more, no wallet holds more than a tenth of it, and shares are paid in ${round.parts} parts${sealed.rules ? ': the token would not have accepted it otherwise' : ''}.`
            : 'This launch was made before the token held its opening round to rules on wallets and shares.'}{' '}
          A wallet is not a person: one owner can hold several.
        </div>
      )}
      {opening && !round.bought && state !== 'Failed' && (
        <div className="small" style={{ marginTop: 6 }} data-testid="opening-times">
          {endsInside
            ? `${symbol} is sealed until ${until}. This round's buy must be made by ${when(round.executeEnd)}, before the seal ends${sealed.endRule ? ': the token would not have accepted a round that could buy later' : ''}. If the buy is not made, the token opens to everyone when the seal ends.`
            : `${symbol} is sealed only until ${until}, and this round's buy can still be made until ${when(round.executeEnd)}. After the seal ends anyone can buy before this round does. This launch was made before the token refused such a round.`}
        </div>
      )}
      {unfit && (
        <div className="small" style={{ marginTop: 6 }} data-testid="opening-unfit">
          This round cannot be named the opening round. {broken ?? binding?.broken ?? ''} <a href={`#/launch/${round.token}`}>Open one that can in the launch guide.</a>
        </div>
      )}
      {mayName && (
        <div style={{ marginTop: 8 }}>
          <button type="button" className="btn small" onClick={() => void name()} disabled={busy} data-testid="name-opening-round">
            <Busy busy={busy}>{busy ? 'Sending…' : 'Name this round as the opening round'}</Busy>
          </button>{' '}
          <span className="small muted">
            Once, and it cannot be undone. <a href={`#/launch/${round.token}`}>The launch guide</a>
          </span>
        </div>
      )}
    </div>
  )
}

function NeedWallet({ what }: { what: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className="btn primary wide" onClick={() => setOpen(true)} data-testid="connect-inline">
        Connect a wallet to {what}
      </button>
      {open && <WalletModal onClose={() => setOpen(false)} />}
    </>
  )
}

/// The connected wallet's tickets in a round, once its ticket key is at hand.
/// One part of one ticket: what a single claim takes.
type Unit = { key: string; index: number; part: number; ticket: OwnedTicket }
const unitKey = (index: number, part: number) => `${index}:${part}`

function useMine(round: RoundView, tickets: bigint[], session: Session | null) {
  // Which parts of which tickets are paid out, by ticket and part.
  const [spent, setSpent] = useState<Record<string, boolean>>({})
  const address = session?.address
  const vault: Vault | null = useVault(address)
  useEffect(() => setSpent({}), [address])
  const mine = useMemo<OwnedTicket[]>(() => (vault ? findTickets(vault, round.id, tickets) : []), [vault, round.id, tickets])
  // Only a round that bought has claims to look for; a failed round pays wallets back and marks no ticket.
  const settled = round.state === 'Bought'
  const key = mine.map((t) => t.index).join(',')
  // Which of them are paid out is worked out here, from the round's public events. Asking the node
  // about each ticket's mark would show it which marks belong to this wallet, before they are ever used.
  const [unknown, setUnknown] = useState(false)
  const remembered = `shoal.spent.${network.chainId}.${network.shoal.toLowerCase()}.${(address ?? '').toLowerCase()}.${round.id}`
  useEffect(() => {
    if (!settled || mine.length === 0) return
    let live = true
    void readPayouts(publicClient, network.shoal, round).then(
      (paid) => {
        if (!live) return
        setUnknown(false)
        setSpent(
          Object.fromEntries(
            mine.flatMap((t) =>
              Array.from({ length: round.parts }, (_, part) => [unitKey(t.index, part), paid.has(spendNullifier(t.identity, network.chainId, network.shoal, round.id, part))]),
            ),
          ),
        )
      },
      () => {
        if (!live) return
        // The node keeps no history: go by what this browser itself paid out.
        let here: string[] = []
        try {
          here = JSON.parse(localStorage.getItem(remembered) ?? '[]') as string[]
        } catch {
          here = []
        }
        setUnknown(true)
        setSpent((s) => ({
          ...Object.fromEntries(mine.flatMap((t) => Array.from({ length: round.parts }, (_, part) => [unitKey(t.index, part), false]))),
          ...Object.fromEntries(here.map((k) => [k, true])),
          ...s,
        }))
      },
    )
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, settled, round.spent, round.id, round.parts])
  const unlock = useCallback(async () => {
    if (!session) return null
    return obtainVault(session)
  }, [session])
  const markSpent = useCallback(
    (unit: string) => {
      setSpent((s) => ({ ...s, [unit]: true }))
      try {
        const here = new Set(JSON.parse(localStorage.getItem(remembered) ?? '[]') as string[])
        here.add(unit)
        localStorage.setItem(remembered, JSON.stringify([...here]))
      } catch {
        // Without storage the page still knows for as long as it is open.
      }
    },
    [remembered],
  )
  return { vault, mine, spent, unknown, unlock, markSpent }
}

function UnlockTickets({ unlock }: { unlock: () => Promise<unknown> }) {
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  return (
    <div className="stack">
      <p className="muted small">One signature brings back your ticket key. It costs nothing and sends nothing to the chain.</p>
      <button
        type="button"
        className="btn"
        disabled={busy}
        data-testid="unlock"
        onClick={() => {
          setBusy(true)
          unlock()
            .catch((e) => toast({ kind: 'bad', text: reason(e) }))
            .finally(() => setBusy(false))
        }}
      >
        <Busy busy={busy}>Show my tickets</Busy>
      </button>
    </div>
  )
}

function MyTickets({ round, tickets }: { round: RoundView; tickets: bigint[] }) {
  const { session } = useWallet()
  const { vault, mine, unlock } = useMine(round, tickets, session)
  if (!session) return null
  return (
    <div className="card stack">
      <h3>Your tickets in this round</h3>
      {!vault ? (
        <UnlockTickets unlock={unlock} />
      ) : mine.length === 0 ? (
        <p className="muted">None yet with this wallet's ticket key.</p>
      ) : (
        <p data-testid="my-tickets">
          <b className="num">{mine.length}</b> <span className="muted">of {round.tickets}. After the buy, each one claims its share on its own.</span>
        </p>
      )}
    </div>
  )
}

/// What OpenFour would sell right now for the round's pot, per ticket.
function useQuote(round: RoundView, ticketCount: number): bigint | null | undefined {
  const [quote, setQuote] = useState<bigint | null | undefined>(undefined)
  useEffect(() => {
    if (ticketCount <= 0) {
      setQuote(undefined)
      return
    }
    let live = true
    const budget = round.ticketSize * BigInt(ticketCount)
    // A sealed token gives no price to anyone; its opening round is shown the price its own buy would get.
    const ask = () =>
      void estimateBuy(publicClient, network.registry, round.token, budget, network.shoal)
        .then(async (q) => {
          if (q !== null) return q
          const sealed = await readSealedLaunch(publicClient, network.registry, round.token, network.shoal)
          return sealed && !sealed.opened ? estimateOpeningBuy(publicClient, network.registry, round.token, sealed, budget, network.shoal) : null
        })
        .then(
          (q) => live && setQuote(q === null ? null : q / BigInt(ticketCount)),
          () => live && setQuote(null),
        )
    ask()
    const timer = window.setInterval(ask, 12_000)
    return () => {
      live = false
      window.clearInterval(timer)
    }
  }, [round.token, round.ticketSize, ticketCount])
  return quote
}

function QuoteLine({ round, quote }: { round: RoundView; quote: bigint | null | undefined }) {
  if (quote === undefined) return null
  const sym = round.tokenInfo.symbol
  if (quote === null) return <p className="hint">OpenFour gives no price for this pot right now.</p>
  const ok = quote >= round.minTokensPerTicket
  return (
    <p className={`hint ${ok ? 'good' : 'bad'}`} data-testid="quote">
      At OpenFour's price right now, each ticket would get about {amount(quote, round.tokenInfo.decimals)} {sym}.{' '}
      {ok ? 'That is above the limit.' : 'That is under the limit, so the buy would not be made.'}
    </p>
  )
}

// --------------------------------------------------------------------- buy

function BuyPanel({ round, tickets, reload }: { round: RoundView; tickets: bigint[]; reload: () => void }) {
  const { session } = useWallet()
  const toast = useToast()
  // In a round with a per-wallet limit, what this wallet has already taken counts.
  const [taken, setTaken] = useState(0)
  useEffect(() => {
    setTaken(0)
    if (!session || round.maxPerWallet === 0) return
    let live = true
    void publicClient.readContract({ address: network.shoal, abi: shoalAbi, functionName: 'boughtBy', args: [round.id, session.address] }).then((n) => live && setTaken(n))
    return () => {
      live = false
    }
  }, [session?.address, round.id, round.maxPerWallet, round.tickets])
  // In a round with a list, whether this wallet is on it. Unknown until the contract answers.
  const [onList, setOnList] = useState<boolean | null>(null)
  useEffect(() => {
    setOnList(null)
    if (!session || (round.invited === 0 && round.invitations === 0)) return
    let live = true
    void isInvited(publicClient, network.shoal, round.id, session.address).then(
      (yes) => live && setOnList(yes),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [session?.address, round.id, round.invited, round.invitations])
  const listed = round.invited > 0 || round.invitations > 0
  // A wallet that is not named by address can still take tickets with a private invitation, if the round has any.
  const byInvitation = round.invitations > 0 && onList === false
  const shutOut = listed && session !== null && onList === false && round.invitations === 0
  // The invitation this wallet's ticket key stands for, once it has been looked up: whether the round lists it, and whether another wallet has used it.
  const [invitation, setInvitation] = useState<{ code: string; onList: boolean; usedBy: Address | null } | null>(null)
  const [otherKey, setOtherKey] = useState('')
  useEffect(() => setInvitation(null), [session?.address, round.id, round.invitations, otherKey])
  const pastedKey = /^0x[0-9a-fA-F]{64}$/.test(otherKey.trim()) ? (otherKey.trim() as `0x${string}`) : null
  /// The invitation key to use: one pasted from another wallet, or this wallet's own.
  const invitationKey = async (s: Session) => (pastedKey ? identityFromSeed(pastedKey) : invitationIdentity(await obtainVault(s)))
  const lookUp = async () => {
    if (!session) return null
    const identity = await invitationKey(session)
    const [codes, usedBy] = await Promise.all([
      readInvitations(publicClient, network.shoal, round.id),
      invitationUsedBy(publicClient, network.shoal, round.id, invitationNullifier(identity, network.chainId, network.shoal, round.id)),
    ])
    const found = { code: invitationCode(identity.commitment), onList: codes.includes(identity.commitment), usedBy }
    setInvitation(found)
    return { identity, codes, ...found }
  }
  // On a test network the stand-in dollar can be minted by anyone, so a visitor can try a round paid in it.
  const [dollars, setDollars] = useState<bigint | null>(null)
  const [minted, setMinted] = useState(0)
  const testDollar = network.test && round.quote !== null && round.pay.symbol === 'tUSD'
  useEffect(() => {
    setDollars(null)
    if (!session || !round.quote) return
    let live = true
    void publicClient.readContract({ address: round.quote, abi: erc20Abi, functionName: 'balanceOf', args: [session.address] }).then((b) => live && setDollars(b))
    return () => {
      live = false
    }
  }, [session?.address, round.quote, round.tickets, minted])
  const mint = async () => {
    if (!session || !round.quote) return
    try {
      setBusy('Getting test dollars…')
      const { request } = await publicClient.simulateContract({
        address: round.quote,
        abi: [{ type: 'function', name: 'mint', stateMutability: 'nonpayable', inputs: [{ type: 'uint256' }], outputs: [] }] as const,
        functionName: 'mint',
        args: [1000n * 10n ** BigInt(round.pay.decimals)],
        account: session.wallet.account!,
      })
      await publicClient.waitForTransactionReceipt({ hash: await session.wallet.writeContract(request as never) })
      setMinted((m) => m + 1)
      toast({ kind: 'good', text: 'Your wallet holds 1,000 more test dollars.' })
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(null)
    }
  }
  const left = round.maxPerWallet === 0 ? Infinity : Math.max(round.maxPerWallet - taken, 0)
  const room = Math.min(MAX_TICKETS_PER_CALL, round.maxTickets - round.tickets, left)
  const [count, setCount] = useState(1)
  const [busy, setBusy] = useState<string | null>(null)
  const n = Math.max(1, Math.min(count, Math.max(room, 1)))
  const cost = round.ticketSize * BigInt(n)
  const quote = useQuote(round, round.tickets + n)
  // In a round that carries a roster the list is the roster's, and nobody can add to it.
  const binding = useRosterBinding(round)
  const notListed = binding
    ? `Your code is not on roster ${binding.roster.id}, whose members alone take tickets in this round. Nobody can be added to this round; its keeper can add you for a later launch.`
    : null

  const buy = async () => {
    if (!session) return
    try {
      setBusy('Getting your ticket key…')
      const vault = await obtainVault(session)
      const commitments = nextCommitments(vault, round.id, tickets, n)
      const ctx = { publicClient, wallet: session.wallet, shoal: network.shoal }
      let hash: string
      if (byInvitation) {
        setBusy('Looking for your invitation…')
        const mine = await lookUp()
        if (!mine) return
        if (!mine.onList) {
          toast({ kind: 'bad', text: notListed ?? "Your invitation code is not on this round's list. Send the code to the round's opener and ask to be added." })
          return
        }
        if (mine.usedBy && mine.usedBy.toLowerCase() !== session.address.toLowerCase()) {
          toast({ kind: 'bad', text: 'This invitation has already been used by another wallet. An invitation serves one wallet in a round.' })
          return
        }
        setBusy('Making the proof of your invitation…')
        const proof = await proveInvitation(
          mine.identity,
          mine.codes,
          { chainId: network.chainId, shoal: network.shoal, round: round.id, wallet: session.address, commitments },
          ARTIFACTS,
        )
        setBusy(round.quote ? `Allowing and sending the ${round.pay.symbol}…` : 'Sending the payment…')
        hash = await actions.buyTicketsInvited(ctx, round.id, commitments, proof, round.ticketSize, round.quote)
      } else {
        setBusy(round.quote ? `Allowing and sending the ${round.pay.symbol}…` : 'Sending the payment…')
        hash = await actions.buyTickets(ctx, round.id, commitments, round.ticketSize, round.quote)
      }
      toast({ kind: 'good', text: `You hold ${n} more ticket${n === 1 ? '' : 's'}.`, hash })
      reload()
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="card stack" data-testid="buy-panel">
      <h2>Take tickets</h2>
      <p className="muted">Every ticket is the same size. Take more for a bigger share.</p>
      {round.maxPerWallet > 0 && (
        <p className="hint" data-testid="wallet-limit">
          One wallet may take at most {round.maxPerWallet} ticket{round.maxPerWallet === 1 ? '' : 's'} in this round{session ? `; yours has ${taken}` : ''}.
        </p>
      )}
      {listed && session && onList !== null && !byInvitation && (
        <div className={onList ? 'note good' : 'note warn'} data-testid="invited-status">
          {onList ? 'This wallet is invited to this round.' : 'This wallet is not invited to this round. Only the round\u2019s opener can add it.'}
        </div>
      )}
      {byInvitation && session && (
        <div className="note stack" data-testid="invitation-status">
          <div>This round is by invitation. If your code is on its list, this wallet can take tickets; the chain shows only that an invited person paid.</div>
          {invitation === null ? (
            <button
              type="button"
              className="btn small"
              disabled={busy !== null}
              data-testid="invitation-check"
              onClick={() => {
                setBusy('Looking for your invitation…')
                lookUp()
                  .catch((e) => toast({ kind: 'bad', text: reason(e) }))
                  .finally(() => setBusy(null))
              }}
            >
              Check my invitation
            </button>
          ) : invitation.onList ? (
            invitation.usedBy && invitation.usedBy.toLowerCase() !== session.address.toLowerCase() ? (
              <div className="bad" data-testid="invitation-result">
                This invitation was already used by another wallet. An invitation serves one wallet in a round.
              </div>
            ) : (
              <div className="good" data-testid="invitation-result">
                Your invitation is on this round's list{invitation.usedBy ? ', and this wallet has used it before: it can take more, up to the limit for one wallet' : ''}.
              </div>
            )
          ) : (
            <div data-testid="invitation-result">
              {notListed ? `${notListed} Your code:` : "Your invitation code is not on this round's list. Send it to the round's opener and ask to be added:"}
              <div className="row" style={{ marginTop: 6 }}>
                <code className="code" data-testid="invitation-code" style={{ wordBreak: 'break-all' }}>
                  {invitation.code}
                </code>
                <Copy text={invitation.code} />
              </div>
            </div>
          )}
          <details>
            <summary className="small muted">Use an invitation made with another wallet</summary>
            <p className="small muted" style={{ margin: '6px 0' }}>
              Paste that invitation's key; the <a href="#/invite">Invitations</a> page of the other wallet shows it.
            </p>
            <input
              type="text"
              className={otherKey.trim() !== '' && !pastedKey ? 'mono bad' : 'mono'}
              value={otherKey}
              onChange={(e) => setOtherKey(e.target.value)}
              placeholder="0x… (64 hex digits)"
              spellCheck={false}
              autoComplete="off"
              data-testid="invitation-key"
            />
          </details>
        </div>
      )}
      {room <= 0 ? (
        <div className="note warn">{round.maxTickets - round.tickets <= 0 ? 'The round is full.' : "Your wallet has reached this round's limit."}</div>
      ) : (
        <>
          <div className="row between">
            <div className="stepper">
              <button type="button" onClick={() => setCount(n - 1)} disabled={n <= 1 || busy !== null} aria-label="One ticket fewer" title="One ticket fewer">
                −
              </button>
              <output data-testid="count">{n}</output>
              <button type="button" onClick={() => setCount(n + 1)} disabled={n >= room || busy !== null} aria-label="One ticket more" title="One ticket more">
                +
              </button>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div className="label">You pay</div>
              <b className="num" style={{ fontSize: 20 }}>
                {amount(cost, round.pay.decimals)} {round.pay.symbol}
              </b>
            </div>
          </div>
          <QuoteLine round={round} quote={quote} />
          {session && round.quote && dollars !== null && dollars < cost && (
            <div className="note warn" data-testid="short-of-quote">
              Your wallet holds {amount(dollars, round.pay.decimals)} {round.pay.symbol}, less than these tickets cost.{' '}
              {testDollar && (
                <button type="button" className="btn" onClick={() => void mint()} disabled={busy !== null} data-testid="mint">
                  Get 1,000 test dollars
                </button>
              )}
            </div>
          )}
          {session ? (
            <button
              type="button"
              className="btn primary big wide"
              onClick={() => void buy()}
              disabled={busy !== null || shutOut || (listed && onList === null) || (byInvitation && invitation !== null && !invitation.onList)}
              data-testid="buy"
            >
              <Busy busy={busy !== null}>
                {busy ?? (shutOut ? 'Not invited to this round' : `Take ${n} ticket${n === 1 ? '' : 's'}${byInvitation ? ' with my invitation' : ''}`)}
              </Busy>
            </button>
          ) : (
            <NeedWallet what="take tickets" />
          )}
          <p className="hint">The chain will show that your wallet paid for {n === 1 ? 'a ticket' : `${n} tickets`}. It will not show which address later holds the tokens.</p>
        </>
      )}
    </div>
  )
}

// --------------------------------------------------------------------- run

function RunPanel({ round, reload }: { round: RoundView; reload: () => void }) {
  const { session } = useWallet()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const quote = useQuote(round, round.tickets)
  // A relayer service may offer to make the buy, and to keep it out of the public mempool.
  // It makes buys only for rounds that named it as their runner.
  const [offer, setOffer] = useState<{ private: boolean } | null>(null)
  useEffect(() => {
    const relayer = getRelayer()
    if (!relayer?.run || !round.runner) return
    let live = true
    relayer.info().then(
      (i) => live && i.runsBuys && i.runner?.toLowerCase() === round.runner?.toLowerCase() && setOffer({ private: i.privateBuys === true }),
      () => undefined,
    )
    return () => {
      live = false
    }
  }, [round.runner])
  // For the first minutes after the close only the round's runner may make the buy.
  const now = useNow()
  const openToAll = Number(round.commitEnd) + RUNNER_TIME
  const runnersTime = round.runner !== null && now < openToAll
  const iAmRunner = round.runner !== null && session?.address.toLowerCase() === round.runner.toLowerCase()
  const viaRelayer = async () => {
    const relayer = getRelayer()
    if (!relayer?.run) return
    setBusy(true)
    try {
      const hash = await relayer.run(round.id)
      toast({ kind: 'good', text: 'The buy is made. Every ticket can claim its share.', hash })
      reload()
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
    }
  }
  const run = async () => {
    if (!session) return
    setBusy(true)
    try {
      const hash = await actions.execute({ publicClient, wallet: session.wallet, shoal: network.shoal }, round.id)
      toast({ kind: 'good', text: 'The buy is made. Every ticket can claim its share.', hash })
      reload()
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="card stack" data-testid="run-panel">
      <h2>Make the buy</h2>
      <p className="muted">The sale is closed. {round.runner ? 'The' : 'Anyone can press the button: the'} whole pot goes to OpenFour in one buy, inside the price limit.</p>
      {round.runner && (
        <p className="note" data-testid="runner-note">
          {runnersTime
            ? `Until ${when(openToAll)} only this round's runner (${short(round.runner)}) may make the buy. After that, anyone may.`
            : `This round's runner (${short(round.runner)}) did not make the buy in its five minutes, so anyone may make it now.`}
        </p>
      )}
      <QuoteLine round={round} quote={quote} />
      {session ? (
        <button type="button" className="btn primary big wide" onClick={() => void run()} disabled={busy || (runnersTime && !iAmRunner)} data-testid="run">
          <Busy busy={busy}>{busy ? 'Buying…' : `Buy with ${amount(round.ticketSize * BigInt(round.tickets), round.pay.decimals)} ${round.pay.symbol}`}</Busy>
        </button>
      ) : (
        <NeedWallet what="make the buy" />
      )}
      {offer && (
        <>
          <button type="button" className="btn wide" onClick={() => void viaRelayer()} disabled={busy} data-testid="run-relayer">
            {offer.private ? 'Let the relayer make it, out of the public mempool' : 'Let the relayer make it'}
          </button>
          {offer.private && <p className="hint">The relayer hands the buy straight to block builders, so nobody can step in front of it.</p>}
        </>
      )}
    </div>
  )
}

/// The opener of a round with a list adds wallets to it while tickets are sold.
function InvitePanel({ round, reload }: { round: RoundView; reload: () => void }) {
  const { session } = useWallet()
  const toast = useToast()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const list = useMemo(() => parseWallets(text), [text])
  const [codeText, setCodeText] = useState('')
  const codes = useMemo(() => parseInvitationCodes(codeText), [codeText])
  // A round that carries a roster for its token takes no more: one wallet or code added would keep it from buying.
  const binding = useRosterBinding(round)
  if (!session || session.address.toLowerCase() !== round.creator.toLowerCase() || binding) return null
  const give = async () => {
    setBusy(true)
    try {
      const hash = await actions.invitePrivately({ publicClient, wallet: session.wallet, shoal: network.shoal }, round.id, codes.commitments)
      toast({ kind: 'good', text: `${codes.commitments.length} private invitation${codes.commitments.length === 1 ? '' : 's'} given.`, hash })
      setCodeText('')
      reload()
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
    }
  }
  const add = async () => {
    setBusy(true)
    try {
      const hash = await actions.invite({ publicClient, wallet: session.wallet, shoal: network.shoal }, round.id, list.wallets)
      toast({ kind: 'good', text: `${list.wallets.length} wallet${list.wallets.length === 1 ? '' : 's'} named as invited.`, hash })
      setText('')
      reload()
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="card stack" data-testid="invite-panel">
      <h3>Invite more</h3>
      <p className="muted small">Add to the lists while tickets are sold. Nothing can be taken off again, and a wallet named by address is public for good.</p>
      <label className="field">
        <span>Invitation codes</span>
        <textarea
          rows={3}
          value={codeText}
          onChange={(e) => setCodeText(e.target.value)}
          placeholder="shoal-invite-…, one per line or separated by commas."
          spellCheck={false}
          className={codes.bad.length > 0 ? 'mono bad' : 'mono'}
          data-testid="invite-codes"
        />
      </label>
      {codes.bad.length > 0 && (
        <div className="hint bad" data-testid="invite-codes-bad">
          Not an invitation code:{' '}
          {codes.bad
            .slice(0, 5)
            .map((b) => `line ${b.line}, "${b.text}"`)
            .join('; ')}
          .
        </div>
      )}
      <button type="button" className="btn" onClick={() => void give()} disabled={busy || codes.commitments.length === 0 || codes.bad.length > 0} data-testid="invite-codes-send">
        <Busy busy={busy}>{busy ? 'Sending…' : `Give ${codes.commitments.length} private invitation${codes.commitments.length === 1 ? '' : 's'}`}</Busy>
      </button>
      <div className="label">Wallets by address</div>
      <textarea
        rows={3}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="One address per line, or separated by commas."
        spellCheck={false}
        className={list.bad.length > 0 ? 'mono bad' : 'mono'}
        data-testid="invite-more"
      />
      {list.bad.length > 0 && (
        <div className="hint bad" data-testid="invite-bad">
          Not an address:{' '}
          {list.bad
            .slice(0, 5)
            .map((b) => `line ${b.line}, "${b.text}"`)
            .join('; ')}
          .
        </div>
      )}
      <button type="button" className="btn" onClick={() => void add()} disabled={busy || list.wallets.length === 0 || list.bad.length > 0} data-testid="invite-send">
        <Busy busy={busy}>{busy ? 'Sending…' : `Invite ${list.wallets.length} wallet${list.wallets.length === 1 ? '' : 's'}`}</Busy>
      </button>
    </div>
  )
}

// ------------------------------------------------------------------- spend

type Destination = 'separate' | 'fresh' | 'paste' | 'self'
type Done = { unit: string; to: Address; hash: string }
/// A claim a relayer holds, to send at a moment it picks.
type Waiting = { unit: string; to: Address; id: string; by: number }

/// The controls for one claim at a time. Where the page offers every part at once, they are folded under it.
function ByPart({ fold, children }: { fold: boolean; children: ReactNode }) {
  if (!fold) return <>{children}</>
  return (
    <details className="more" data-testid="by-part">
      <summary>Choose part by part</summary>
      <div className="stack" style={{ marginTop: 14 }}>
        {children}
      </div>
    </details>
  )
}

/// A relayer's fee as a share of what the claim pays, in words: "1.2%".
/// A ticket size, in the native coin, that a round with real money might use: what a fixed gift is weighed against.
const REALISTIC_TICKET = 10n ** 17n
/// Why a gift of coin takes a large part of a small claim, and what the relayer would keep of a claim from a
/// ticket of a realistic size. Empty where the gift is already small against the claim.
function giftWeight(round: RoundView, fee: bigint, extra: bigint, share: bigint): string {
  if (share === 0n || extra * 100n < share || round.quote || round.ticketSize >= REALISTIC_TICKET) return ''
  const atSize = fee + (extra * round.ticketSize) / REALISTIC_TICKET
  return ` The gift is a fixed amount of coin, so it weighs on a ticket as small as this round's ${amount(round.ticketSize)} ${network.currency}; with a ticket of ${amount(REALISTIC_TICKET)} ${network.currency} the relayer would keep about ${percent(atSize, share)}.`
}
function percent(part: bigint, whole: bigint): string {
  if (whole === 0n) return '0%'
  const hundredths = Number((part * 10_000n + whole / 2n) / whole)
  return `${(hundredths / 100).toFixed(hundredths % 100 === 0 ? 0 : hundredths % 10 === 0 ? 1 : 2)}%`
}
const DELAYS: [number, string][] = [
  [120, '2 minutes'],
  [600, '10 minutes'],
  [3600, 'an hour'],
  [21600, '6 hours'],
  [86400, 'a day'],
]
/// The time a held claim is spread over unless the holder picks another: the longest the relayer offers, up to
/// an hour. Claims handed over together and sent within minutes of each other stand together on the chain; the
/// longer the spread, the fewer payouts of a round fall near one another, and the later the tokens arrive. An
/// hour is the start because few would wait longer unasked; six hours and a day are there to pick.
const DEFAULT_SPREAD = 3_600
const defaultDelay = (delays: [number, string][]) => delays.filter(([s]) => s <= DEFAULT_SPREAD).at(-1) ?? delays[0]!

/// The claim panel of the connected wallet. Another wallet gets a panel of its own: nothing chosen or made for one is carried to the next.
function SpendPanel(props: { round: RoundView; tickets: bigint[]; reload: () => void }) {
  const { session } = useWallet()
  return <ClaimPanel key={session?.address ?? ''} {...props} />
}

function ClaimPanel({ round, tickets, reload }: { round: RoundView; tickets: bigint[]; reload: () => void }) {
  const { session } = useWallet()
  const toast = useToast()
  const { vault, mine, spent, unknown, unlock, markSpent } = useMine(round, tickets, session)
  const relayer = useMemo(() => getRelayer(), [])
  const [info, setInfo] = useState<RelayInfo | null>(null)
  // A share that comes in parts goes to a new address for every part unless its holder says otherwise.
  const [dest, setDest] = useState<Destination>(round.parts > 1 ? 'separate' : 'fresh')
  const [fresh, setFresh] = useState<Fresh | null>(null)
  const [separate, setSeparate] = useState<Fresh[]>([])
  const [saved, setSaved] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [pasted, setPasted] = useState('')
  const [via, setVia] = useState<'relayer' | 'direct'>(relayer ? 'relayer' : 'direct')
  const [count, setCount] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const [done, setDone] = useState<Done[]>([])
  const [wantGift, setWantGift] = useState(true)
  // A claim handed to a relayer service is sent at a random moment unless its owner chooses otherwise. Where
  // the relayer is this page, holding a claim means keeping the page open, so that stays a choice.
  const [later, setLater] = useState(relayer?.kind === 'service')
  const [within, setWithin] = useState(0)
  const [waiting, setWaiting] = useState<Waiting[]>([])
  // What a relayer service holds outlives this page, so the page remembers it; the relayer built into a test network is the page itself.
  const heldKey = `shoal.held.${network.chainId}.${network.shoal.toLowerCase()}.${(session?.address ?? '').toLowerCase()}.${round.id}`
  const remembers = relayer?.kind === 'service' && session !== null
  useEffect(() => {
    if (!remembers) return
    try {
      const kept = JSON.parse(localStorage.getItem(heldKey) ?? '[]') as Waiting[]
      setWaiting(Array.isArray(kept) ? kept.filter((w) => typeof w?.id === 'string' && typeof w?.unit === 'string') : [])
    } catch {
      setWaiting([])
    }
  }, [heldKey, remembers])
  const putWaiting = (change: (all: Waiting[]) => Waiting[]) =>
    setWaiting((all) => {
      const next = change(all)
      if (remembers) {
        try {
          localStorage.setItem(heldKey, JSON.stringify(next))
        } catch {
          // Without storage the page still knows for as long as it is open.
        }
      }
      return next
    })
  // Every part at once: the new addresses, shown to be saved before anything is sent.
  const [plan, setPlan] = useState<{ unit: Unit; fresh: Fresh }[] | null>(null)
  const [planSaved, setPlanSaved] = useState(false)
  const [allWithin, setAllWithin] = useState(0)
  const [giftQuote, setGiftQuote] = useState<RelayQuote | null>(null)
  // Why the relayer names no gift now, when it refuses: it adds coin only while the token sells for enough to cover it.
  const [giftRefused, setGiftRefused] = useState<string | null>(null)
  const [plainQuote, setPlainQuote] = useState<RelayQuote | null>(null)
  const [quoteError, setQuoteError] = useState<string | null>(null)

  useEffect(() => {
    if (relayer) void relayer.info().then(setInfo, () => setInfo(null))
  }, [relayer])

  // A round may keep its shares back for a while after its buy, and pay them in parts; the contract refuses a claim before its part's time.
  const now = useNow()
  const units = useMemo<Unit[]>(
    () => Array.from({ length: round.parts }, (_, part) => mine.map((ticket) => ({ key: unitKey(ticket.index, part), index: ticket.index, part, ticket }))).flat(),
    [mine, round.parts],
  )
  const left = units.filter((u) => spent[u.key] !== true && !waiting.some((w) => w.unit === u.key))
  // What can be claimed now: the parts whose time has come, the earliest part first.
  const unspent = left.filter((u) => Number(partOpensAt(round, u.part)) <= now)
  const known = mine.length > 0 && units.every((u) => spent[u.key] !== undefined)
  const n = Math.max(1, Math.min(count || unspent.length, unspent.length))
  const sym = round.tokenInfo.symbol
  const decimals = round.tokenInfo.decimals
  // The part the next claim takes; its share is what the relayer's fee is measured against.
  const part = unspent[0]?.part ?? left[0]?.part ?? 0
  const share = partShare(round, part).tokens
  const nextOpens = left.length > 0 && unspent.length === 0 ? Number(partOpensAt(round, left[0]!.part)) : 0
  // What the relayer asks for one ticket, without a gift. A relayer may refuse
  // a round whose tickets are too small to pay for its gas.
  useEffect(() => {
    let live = true
    setPlainQuote(null)
    setQuoteError(null)
    if (relayer && via === 'relayer')
      void relayer.quote(round, 'claim', false, part).then(
        (q) => live && setPlainQuote(q),
        (e) => live && setQuoteError(reason(e)),
      )
    return () => {
      live = false
    }
  }, [relayer, via, round.id, round.tokensPerTicket, round.state, part])
  const useRelayer = via === 'relayer' && relayer !== null && info !== null && plainQuote !== null
  const fee = useRelayer ? plainQuote.fee : 0n
  // Coin for network fees on the receiving address, added by the relayer to
  // the first claim and paid for in tokens.
  const giftOffered = useRelayer && BigInt(info.gift) > 0n && dest !== 'self' && !round.quote
  const giftOn = giftOffered && wantGift
  // A relayer that holds requests can send this one at a moment of its own choosing.
  const delays = useRelayer && relayer.sendLater ? DELAYS.filter(([s]) => s <= (info.maxDelay ?? 0)) : []
  const delay = later && delays.length > 0 ? (delays.find(([s]) => s === within) ?? defaultDelay(delays)) : null

  // Ask what became of the requests a relayer holds. The timer outlives renders; it reads the latest of everything through a ref.
  const settle = useRef<(w: Waiting, h: Held) => void>(() => undefined)
  settle.current = (w, h) => {
    if (h.state === 'waiting') return
    putWaiting((all) => all.filter((x) => x.id !== w.id))
    if (h.state === 'sent') {
      // A relayer that found the claim on the chain after a failed send has no transaction to name.
      const hash = h.hash
      markSpent(w.unit)
      if (hash) setDone((d) => (d.some((x) => x.hash === hash) ? d : [...d, { unit: w.unit, to: w.to, hash }]))
      toast({ kind: 'good', text: 'The relayer sent a claim it was holding.' })
      reload()
    } else {
      toast({ kind: 'bad', text: `The relayer did not send the request it was holding: ${h.error ?? 'no reason given'} The ticket is still yours.` })
    }
  }
  const forget = useRef<(w: Waiting) => void>(() => undefined)
  forget.current = (w) => putWaiting((all) => all.filter((x) => x.id !== w.id))
  const waitingNow = useRef(waiting)
  waitingNow.current = waiting
  const holding = waiting.length > 0
  useEffect(() => {
    const ask = relayer?.held
    if (!holding || !ask) return
    const timer = setInterval(() => {
      for (const w of waitingNow.current)
        void ask(w.id).then(
          (h) => settle.current(w, h),
          // A relayer that no longer knows the request does not hold it: the claim is offered again.
          (e: unknown) => /No such/.test(String((e as Error)?.message)) && forget.current(w),
        )
    }, 3000)
    return () => clearInterval(timer)
  }, [holding, relayer])
  useEffect(() => {
    let live = true
    setGiftQuote(null)
    setGiftRefused(null)
    if (giftOn && relayer)
      void relayer.quote(round, 'claim', true, part).then(
        (q) => live && setGiftQuote(q),
        (e: unknown) => live && setGiftRefused(reason(e)),
      )
    return () => {
      live = false
    }
  }, [giftOn, relayer, round.id, round.tokensPerTicket, part])
  const gifted = giftOn && giftQuote !== null && giftQuote.gift > 0n ? giftQuote : null
  const extra = gifted ? gifted.fee - fee : 0n
  // One gift for one address; where every claim goes to its own address, each carries one.
  const gifts = dest === 'separate' ? n : 1

  const typed = readAddress(pasted)
  const to: Address | null =
    dest === 'self' ? (session?.address ?? null) : dest === 'fresh' ? (fresh?.address ?? null) : dest === 'separate' ? (separate[0]?.address ?? null) : typed.address
  const pastedIsPayer = dest === 'paste' && to !== null && session !== null && to.toLowerCase() === session.address.toLowerCase()
  const roundOpensIn = round.claimDelay > 0 ? Number(round.claimsOpenAt) - now : 0
  const opensIn = roundOpensIn > 0 ? roundOpensIn : nextOpens > 0 ? nextOpens - now : 0
  const ready =
    to !== null && (dest !== 'fresh' || saved) && (dest !== 'separate' || (saved && separate.length >= n)) && unspent.length > 0 && (via === 'direct' || useRelayer) && opensIn <= 0

  const spend = async () => {
    if (!session || !to || !vault) return
    const results: Done[] = []
    const first = to
    try {
      for (let i = 0; i < n; i++) {
        const u = unspent[i]!
        const to = dest === 'separate' ? separate[i]!.address : first
        // The relayer names one fee and one gift for a part of this round, whenever it is asked.
        let quote: RelayQuote = { fee: 0n, gift: 0n }
        if (useRelayer) quote = await relayer.quote(round, 'claim', (i === 0 || dest === 'separate') && giftOn, u.part)
        setBusy(`Making proof ${i + 1} of ${n}…`)
        const proof = await proveSpend(
          u.ticket.identity,
          tickets,
          {
            chainId: network.chainId,
            shoal: network.shoal,
            round: round.id,
            action: ACTION_CLAIM,
            part: u.part,
            to,
            relayer: useRelayer ? info.relayer : undefined,
            ...quote,
          },
          ARTIFACTS,
        )
        setBusy(`Sending ${i + 1} of ${n}…`)
        let hash: string
        if (useRelayer && delay && relayer.sendLater) {
          setBusy(`Handing ${i + 1} of ${n} to the relayer…`)
          const h = await relayer.sendLater(relayRequest(network.chainId, network.shoal, round.id, 'claim', to, info.relayer, quote, proof, u.part), delay[0])
          putWaiting((all) => [...all, { unit: u.key, to, id: h.id, by: h.by }])
          continue
        } else if (useRelayer) {
          hash = await relayer.send(relayRequest(network.chainId, network.shoal, round.id, 'claim', to, info.relayer, quote, proof, u.part))
        } else {
          const ctx = { publicClient, wallet: session.wallet, shoal: network.shoal }
          const s = { id: round.id, part: u.part, proof, to, relayer: '0x0000000000000000000000000000000000000000' as Address, fee: 0n }
          hash = await actions.claim(ctx, s)
        }
        markSpent(u.key)
        results.push({ unit: u.key, to, hash })
        setDone((d) => [...d, { unit: u.key, to, hash }])
      }
      // The addresses that were paid are used up: the next claims get new ones.
      if (dest === 'separate') {
        setSeparate((all) => all.slice(n))
        setSaved(false)
      }
      if (results.length > 0)
        toast({
          kind: 'good',
          text: round.parts > 1 ? `${results.length} part${results.length === 1 ? '' : 's'} claimed.` : `${results.length} ticket${results.length === 1 ? '' : 's'} claimed.`,
        })
      else if (delay) toast({ kind: 'good', text: `The relayer holds ${n === 1 ? 'the request' : `${n} requests`} and will send within ${delay[1]}.` })
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(null)
      setCount(0)
      reload()
    }
  }

  // ---- every part at once, each to a new address, handed to the relayer in one go
  const canHold = useRelayer && relayer.sendLater !== undefined && delays.length > 0
  // A relayer holds a claim only so far ahead; an hour is left for the time the proofs take.
  const reach = (u: Unit) => Number(partOpensAt(round, u.part)) <= now + (canHold ? MAX_HOLD_AHEAD - 3600 : 0)
  const handable = left.filter(reach)
  const tooFar = left.filter((u) => !reach(u))
  const allOffered = round.parts > 1 && useRelayer && handable.length > 0
  const allDelay = canHold ? (delays.find(([sec]) => sec === allWithin) ?? defaultDelay(delays)) : null
  const unitName = (u: Unit) => `Part ${u.part + 1}${mine.length > 1 ? `, ticket ${mine.findIndex((t) => t.index === u.index) + 1}` : ''}`
  /// The relayer takes only so many requests a minute; wait and ask again.
  const patient = async <T,>(ask: () => Promise<T>): Promise<T> => {
    for (;;) {
      try {
        return await ask()
      } catch (e) {
        if (!/Too many/.test(String((e as Error).message))) throw e
        setBusy('The relayer asks for a pause; going on in a minute…')
        await new Promise((r) => setTimeout(r, 65_000))
      }
    }
  }
  const claimAll = async () => {
    if (!session || !vault || !plan || !useRelayer) return
    let handed = 0
    try {
      for (const [i, item] of plan.entries()) {
        const u = item.unit
        const to = item.fresh.address
        setBusy(`Making proof ${i + 1} of ${plan.length}…`)
        const quote = await patient(() => relayer.quote(round, 'claim', giftOn, u.part))
        const proof = await proveSpend(
          u.ticket.identity,
          tickets,
          { chainId: network.chainId, shoal: network.shoal, round: round.id, action: ACTION_CLAIM, part: u.part, to, relayer: info.relayer, ...quote },
          ARTIFACTS,
        )
        const request = relayRequest(network.chainId, network.shoal, round.id, 'claim', to, info.relayer, quote, proof, u.part)
        setBusy(`Handing ${i + 1} of ${plan.length} to the relayer…`)
        const hold = relayer.sendLater
        if (allDelay && hold) {
          const h = await patient(() => hold(request, allDelay[0]))
          putWaiting((all) => [...all, { unit: u.key, to, id: h.id, by: h.by }])
        } else {
          const hash = await patient(() => relayer.send(request))
          markSpent(u.key)
          setDone((d) => [...d, { unit: u.key, to, hash }])
        }
        handed++
      }
      toast({
        kind: 'good',
        text: allDelay ? `The relayer holds ${handed} claim${handed === 1 ? '' : 's'} and sends each at a moment of its own.` : `${handed} part${handed === 1 ? '' : 's'} claimed.`,
      })
    } catch (e) {
      toast({ kind: 'bad', text: `${reason(e)}${handed > 0 ? ` ${handed} of ${plan.length} were handed over; the rest are still yours to claim.` : ''}` })
    } finally {
      // What was handed over leaves the list; what was not stays, with its addresses, to be tried again.
      setPlan(handed >= plan.length ? null : plan.slice(handed))
      if (handed >= plan.length) setPlanSaved(false)
      setBusy(null)
      reload()
    }
  }

  return (
    <div className="card stack" data-testid="spend-panel">
      <h2>Claim your share</h2>
      <p className="muted">
        Each ticket is worth{' '}
        <b className="num" style={{ color: 'var(--text)' }}>
          {amount(round.tokensPerTicket, decimals)} {sym}
        </b>
        {round.backPerTicket >= 10n ** BigInt(Math.max(round.pay.decimals - 6, 0)) && (
          <>
            {' '}
            and {amount(round.backPerTicket, round.pay.decimals)} {round.pay.symbol} that OpenFour did not spend
          </>
        )}
        {round.parts > 1 && (
          <>
            , paid in {round.parts} equal parts of {amount(partShare(round, 0).tokens, decimals)} {sym}
          </>
        )}
        . Your proof says "I hold one of this round's {round.tickets} tickets" and nothing more.
      </p>
      {round.parts > 1 && (
        <div data-testid="parts">
          <p className="hint">Each part has a proof of its own and can go to an address of its own. Nothing on the chain says that two parts came from one ticket.</p>
          <table className="see" data-testid="parts-table">
            <thead>
              <tr>
                <th>Part</th>
                <th>Can be claimed</th>
                {vault && known && <th>Yours</th>}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: round.parts }, (_, p) => {
                const at = Number(partOpensAt(round, p))
                const mineOf = units.filter((u) => u.part === p)
                const claimed = mineOf.filter((u) => spent[u.key] === true).length
                const held = mineOf.filter((u) => waiting.some((w) => w.unit === u.key)).length
                return (
                  <tr key={p} data-testid={`part-${p}`}>
                    <td>
                      {p + 1} of {round.parts}
                    </td>
                    <td>{at <= now ? `since ${when(at)}` : `in ${duration(at - now)}, at ${when(at)}`}</td>
                    {vault && known && (
                      <td data-testid={`part-${p}-mine`}>
                        {claimed} of {mineOf.length} claimed{held > 0 ? `, ${held} with the relayer` : ''}
                      </td>
                    )}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      {roundOpensIn > 0 ? (
        <div className="note" data-testid="claims-closed">
          <b>Claims open in {duration(roundOpensIn)}</b>, at {when(round.claimsOpenAt)}. Your tickets lose nothing by waiting.
        </div>
      ) : (
        opensIn > 0 && (
          <div className="note" data-testid="next-part">
            <b>The next part opens in {duration(opensIn)}</b>, at {when(nextOpens)}. The rest of your share loses nothing by waiting.
          </div>
        )
      )}

      {!session ? (
        <NeedWallet what="claim" />
      ) : !vault ? (
        <UnlockTickets unlock={unlock} />
      ) : mine.length === 0 ? (
        <div className="note">This wallet's ticket key holds no ticket in this round.</div>
      ) : !known ? (
        <p className="muted">Checking your tickets…</p>
      ) : (
        <>
          <div className="note" data-testid="ticket-status">
            {round.parts > 1 ? (
              <>
                You hold <b>{mine.length}</b> ticket{mine.length === 1 ? '' : 's'} here, {round.parts} parts each; <b>{unspent.length}</b> part{unspent.length === 1 ? '' : 's'} can
                be claimed now, <b>{left.length - unspent.length}</b> later.
              </>
            ) : (
              <>
                You hold <b>{mine.length}</b> ticket{mine.length === 1 ? '' : 's'} here; <b>{left.length}</b> still to claim.
              </>
            )}
          </div>
          {unknown && round.spent > 0 && (
            <p className="hint" data-testid="spent-unknown">
              This node does not serve the round's history, so the page cannot tell which of your tickets were paid out from another device. A ticket that is already paid out is
              refused when you try it.
            </p>
          )}

          {left.length > 0 && allOffered && (
            <div className="card flat stack" data-testid="claim-all">
              {!plan ? (
                <>
                  <p className="small muted" data-testid="claim-all-terms">
                    A new address for each of your {handable.length} part{handable.length === 1 ? '' : 's'}.
                    {allDelay && ' The relayer sends each claim at a moment of its own once its part is open, so neither address nor time ties two of them.'}
                    {tooFar.length > 0 &&
                      ` ${tooFar.length} more open${tooFar.length === 1 ? 's' : ''} too far ahead for a relayer to hold: claim ${tooFar.length === 1 ? 'it' : 'them'} later.`}
                  </p>
                  {allDelay && (
                    <label className="row small">
                      <span className="muted">Each is sent within</span>
                      <select value={allDelay[0]} onChange={(e) => setAllWithin(Number(e.target.value))} style={{ width: 'auto' }} data-testid="claim-all-within">
                        {delays.map(([sec, name]) => (
                          <option key={sec} value={sec}>
                            {name}
                          </option>
                        ))}
                      </select>
                      <span className="muted">of its part opening</span>
                    </label>
                  )}
                  <button
                    type="button"
                    className="btn primary big wide"
                    disabled={busy !== null}
                    data-testid="claim-all-make"
                    onClick={() => {
                      setPlan(handable.map((unit) => ({ unit, fresh: makeFresh() })))
                      setPlanSaved(false)
                    }}
                  >
                    Claim every part, each to a new address
                  </button>
                </>
              ) : (
                <>
                  <h3>Save these keys first</h3>
                  <ul className="list" data-testid="claim-all-list">
                    {plan.map(({ unit, fresh }) => {
                      const at = Number(partOpensAt(round, unit.part))
                      return (
                        <li key={unit.key}>
                          <span className="muted small" style={{ flex: 'none' }}>
                            {unitName(unit)}
                          </span>
                          <b className="mono grow small" style={{ wordBreak: 'break-all' }}>
                            {fresh.address}
                          </b>
                          {at > now && <span className="muted small">opens in {duration(at - now)}</span>}
                        </li>
                      )
                    })}
                  </ul>
                  <div className="note warn">
                    <b>Keep their keys.</b> A key is the only way to use what lands on its address. Nothing is sent until you have saved them.
                  </div>
                  <div className="row">
                    <button
                      type="button"
                      className="btn small"
                      data-testid="claim-all-download"
                      onClick={() =>
                        download(
                          `shoal-wallets-round-${round.id}.json`,
                          JSON.stringify(
                            plan.map(({ unit, fresh }) => ({ part: unit.part + 1, address: fresh.address, privateKey: fresh.key })),
                            null,
                            2,
                          ),
                        )
                      }
                    >
                      Download the keys
                    </button>
                    <button
                      type="button"
                      className="btn small ghost"
                      disabled={busy !== null}
                      onClick={() => {
                        setPlan(null)
                        setPlanSaved(false)
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                  <label className="row small" style={{ cursor: 'pointer' }}>
                    <input type="checkbox" checked={planSaved} onChange={(e) => setPlanSaved(e.target.checked)} data-testid="claim-all-saved" /> I have saved these keys
                  </label>
                  <p className="hint" data-testid="claim-all-fee">
                    The relayer keeps about {percent(gifted ? gifted.fee : fee, share)} of each part
                    {gifted ? `, which pays for the ${amount(gifted.gift)} ${network.currency} it adds to each new address for network fees` : ''}.
                    {gifted ? giftWeight(round, fee, extra, share) : ''}
                    {allDelay
                      ? ` Each claim is sent within ${allDelay[1]} of its part opening.${relayer?.kind === 'built-in' ? ' On this test network the relayer is this page: keep it open until then.' : ' You can close the page once they are handed over.'}`
                      : ''}
                  </p>
                  <button type="button" className="btn primary big wide" onClick={() => void claimAll()} disabled={!planSaved || busy !== null} data-testid="claim-all-send">
                    <Busy busy={busy !== null}>{busy ?? `Hand ${plan.length} claim${plan.length === 1 ? '' : 's'} to the relayer`}</Busy>
                  </button>
                </>
              )}
            </div>
          )}
          {left.length > 0 && !plan && (
            <ByPart fold={allOffered}>
              <div>
                <div className="label">Where should it go?</div>
                <div className="seg" role="tablist">
                  {(round.parts > 1 || left.length > 1) && (
                    <button type="button" className={dest === 'separate' ? 'on' : ''} onClick={() => setDest('separate')} data-testid="dest-separate">
                      A new wallet for each
                    </button>
                  )}
                  <button type="button" className={dest === 'fresh' ? 'on' : ''} onClick={() => setDest('fresh')} data-testid="dest-fresh">
                    {round.parts > 1 || left.length > 1 ? 'One new wallet' : 'A new wallet'}
                  </button>
                  <button type="button" className={dest === 'paste' ? 'on' : ''} onClick={() => setDest('paste')} data-testid="dest-paste">
                    An address I give
                  </button>
                  <button type="button" className={dest === 'self' ? 'on' : ''} onClick={() => setDest('self')} data-testid="dest-self">
                    This wallet
                  </button>
                </div>
              </div>

              {dest === 'separate' && (
                <div className="stack" data-testid="separate">
                  <p className="muted small">Each claim goes to a new wallet made in this browser. Do not move their tokens together afterwards: that would tie them.</p>
                  {separate.length < n ? (
                    <button
                      type="button"
                      className="btn"
                      data-testid="make-separate"
                      disabled={unspent.length === 0}
                      onClick={() => {
                        setSeparate((all) => [...all, ...Array.from({ length: n - all.length }, () => makeFresh())])
                        setSaved(false)
                      }}
                    >
                      Make {n} new wallet{n === 1 ? '' : 's'}
                    </button>
                  ) : (
                    <div className="card flat stack">
                      <ul className="list" data-testid="separate-list">
                        {separate.slice(0, Math.min(n, unspent.length)).map((f, i) => (
                          <li key={f.address}>
                            <span className="muted small">{round.parts > 1 ? `Part ${unspent[i]!.part + 1}` : `Ticket ${i + 1}`}</span>
                            <b className="mono grow small">{f.address}</b>
                          </li>
                        ))}
                      </ul>
                      <div className="note warn">
                        <b>Keep their keys.</b> A key is the only way to use what lands on its wallet. Import each into your wallet app as a new account.
                      </div>
                      <div className="row">
                        <button
                          type="button"
                          className="btn small"
                          data-testid="download-separate"
                          onClick={() =>
                            download(
                              `shoal-wallets-round-${round.id}.json`,
                              JSON.stringify(
                                separate.slice(0, n).map((f) => ({ address: f.address, privateKey: f.key })),
                                null,
                                2,
                              ),
                            )
                          }
                        >
                          Download the keys
                        </button>
                      </div>
                      <label className="row small" style={{ cursor: 'pointer' }}>
                        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} data-testid="saved" /> I have saved these keys
                      </label>
                    </div>
                  )}
                </div>
              )}

              {dest === 'fresh' && (
                <div className="stack">
                  {!fresh ? (
                    <>
                      <p className="muted small">Made in this browser, with no history that ties it to the wallet that paid.</p>
                      <div className="row">
                        <button
                          type="button"
                          className="btn"
                          data-testid="make-fresh"
                          onClick={() => {
                            setFresh(makeFresh())
                            setSaved(false)
                            setShowKey(false)
                          }}
                        >
                          Make a new wallet
                        </button>
                        {listFresh().length > 0 && (
                          <select
                            aria-label="Use a wallet made earlier"
                            style={{ width: 'auto' }}
                            value=""
                            onChange={(e) => {
                              const f = listFresh().find((x) => x.address === e.target.value)
                              if (f) {
                                setFresh(f)
                                setSaved(true)
                              }
                            }}
                          >
                            <option value="">or one made here earlier…</option>
                            {listFresh().map((f) => (
                              <option key={f.address} value={f.address}>
                                {f.address.slice(0, 10)}…{f.address.slice(-6)}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="card flat stack">
                      <div className="row between">
                        <div>
                          <div className="label">New wallet</div>
                          <b className="mono" data-testid="fresh-address">
                            {fresh.address}
                          </b>
                        </div>
                        <Copy text={fresh.address} />
                      </div>
                      <div className="note warn">
                        <b>Keep its key.</b> The key is the only way to use what lands there. Import it into your wallet app as a new account.
                      </div>
                      <div className="row">
                        <button type="button" className="btn small" onClick={() => setShowKey((s) => !s)}>
                          {showKey ? 'Hide the key' : 'Show the key'}
                        </button>
                        <button
                          type="button"
                          className="btn small"
                          onClick={() => download(`shoal-wallet-${fresh.address.slice(2, 10)}.json`, JSON.stringify({ address: fresh.address, privateKey: fresh.key }, null, 2))}
                        >
                          Download the key
                        </button>
                        <button type="button" className="btn small ghost" onClick={() => setFresh(null)}>
                          Use another
                        </button>
                      </div>
                      {showKey && <code className="code codeblock">{fresh.key}</code>}
                      <label className="row small" style={{ cursor: 'pointer' }}>
                        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} data-testid="saved" /> I have saved this key
                      </label>
                    </div>
                  )}
                </div>
              )}

              {dest === 'paste' && (
                <label className="field">
                  <span>Address</span>
                  <input
                    type="text"
                    className={typed.error ? 'bad' : ''}
                    value={pasted}
                    onChange={(e) => setPasted(e.target.value)}
                    placeholder="0x…"
                    spellCheck={false}
                    data-testid="paste-address"
                  />
                  {typed.error && (
                    <div className="hint bad" data-testid="paste-error">
                      {typed.error}
                    </div>
                  )}
                </label>
              )}

              {(dest === 'self' || pastedIsPayer) && (
                <div className="note warn" data-testid="self-warning">
                  <b>This shows the link.</b> The tokens would land on the connected wallet. If it paid for the tickets, anyone can see that payer and holder are the same.
                </div>
              )}

              <div>
                <div className="label">Who sends the transaction?</div>
                <div className="seg">
                  <button type="button" className={via === 'relayer' ? 'on' : ''} onClick={() => setVia('relayer')} disabled={!relayer} data-testid="via-relayer">
                    A relayer
                  </button>
                  <button type="button" className={via === 'direct' ? 'on' : ''} onClick={() => setVia('direct')} data-testid="via-direct">
                    My connected wallet
                  </button>
                </div>
                {via === 'relayer' && relayer && (
                  <p className="hint">
                    {quoteError ? (
                      <span className="bad" data-testid="relayer-refuses">
                        {quoteError}
                      </span>
                    ) : (
                      <>
                        The relayer sends the transaction and keeps{' '}
                        <b data-testid="fee-share">{plainQuote ? `${amount(plainQuote.fee, decimals)} ${sym}, ${percent(plainQuote.fee, share)}` : '…'}</b> of each{' '}
                        {round.parts > 1 ? "claim's part" : "ticket's share"}. It cannot change where the rest goes.
                      </>
                    )}
                    {relayer.kind === 'built-in' && ' On this test network the relayer runs inside this page.'}
                  </p>
                )}
                {via === 'relayer' && !relayer && <p className="hint">No relayer is set up for this network.</p>}
                {giftOffered && (
                  <label className="opt">
                    <input type="checkbox" checked={wantGift} onChange={(e) => setWantGift(e.target.checked)} data-testid="gift" />
                    <span>
                      Add a little {network.currency} for network fees on that address
                      <span className="hint" style={{ display: 'block', marginTop: 2 }} data-testid="gift-terms">
                        {!wantGift
                          ? `Without it the address holds no ${network.currency}, and funding it from your own wallet would tie the two together.`
                          : gifted
                            ? `The relayer adds ${amount(gifted.gift)} ${network.currency} to ${dest === 'separate' ? 'each claim' : 'the first claim'} and takes ${amount(extra, decimals)} ${sym} more for it, ${percent(extra, share)} of the claim: ${percent(gifted.fee, share)} with its fee.${giftWeight(round, fee, extra, share)}`
                            : giftQuote
                              ? 'The tickets of this round are too small to pay for a gift under the limit on the fee, so none will be added.'
                              : (giftRefused ?? 'Asking the relayer for its price…')}
                      </span>
                    </span>
                  </label>
                )}
                {delays.length > 0 && (
                  <label className="opt">
                    <input type="checkbox" checked={later} onChange={(e) => setLater(e.target.checked)} data-testid="later" />
                    <span>
                      Send at a random moment within{' '}
                      <select value={delay ? delay[0] : defaultDelay(delays)[0]} onChange={(e) => setWithin(Number(e.target.value))} disabled={!later} data-testid="later-within">
                        {delays.map(([s, name]) => (
                          <option key={s} value={s}>
                            {name}
                          </option>
                        ))}
                      </select>
                      <span className="hint" style={{ display: 'block', marginTop: 2 }} data-testid="later-terms">
                        {later
                          ? `The relayer sends each claim at a moment it picks at random, so its time is not the time you were here.${relayer?.kind === 'built-in' ? ' On this test network the relayer is this page: keep it open until then.' : ' You can close the page.'}`
                          : 'A claim sent now shows when you were here.'}
                      </span>
                    </span>
                  </label>
                )}
                {via === 'direct' && dest !== 'self' && (
                  <div className="note warn" style={{ marginTop: 8 }}>
                    Your connected wallet will appear on chain as the sender of this claim, next to the address it pays. Use a relayer if that wallet paid for the tickets.
                  </div>
                )}
              </div>

              {unspent.length > 1 && (
                <div className="row between">
                  <span className="label" style={{ margin: 0 }}>
                    {round.parts > 1 ? 'How many claims now' : 'How many tickets now'}
                  </span>
                  <div className="stepper">
                    <button type="button" onClick={() => setCount(n - 1)} disabled={n <= 1 || busy !== null} aria-label="One claim fewer" title="One claim fewer">
                      −
                    </button>
                    <output>{n}</output>
                    <button type="button" onClick={() => setCount(n + 1)} disabled={n >= unspent.length || busy !== null} aria-label="One claim more" title="One claim more">
                      +
                    </button>
                  </div>
                </div>
              )}

              <button type="button" className="btn primary big wide" onClick={() => void spend()} disabled={!ready || busy !== null} data-testid="spend">
                <Busy busy={busy !== null}>
                  {busy ??
                    (opensIn > 0
                      ? `${roundOpensIn > 0 ? 'Claims open' : 'The next part opens'} in ${duration(opensIn)}`
                      : `Claim ${amount(unspent.slice(0, n).reduce((sum, u) => sum + partShare(round, u.part).tokens - fee, 0n) - extra * BigInt(gifts), decimals)} ${sym}`)}
                </Busy>
              </button>
              {n > 1 && (dest === 'fresh' || dest === 'paste') && (
                <p className="hint" data-testid="together-hint">
                  All {n} go to one address, so they can be seen to belong together.
                </p>
              )}
              {n > 1 && dest === 'separate' && !delay && (
                <p className="hint" data-testid="burst-hint">
                  Sent now, these claims land within a minute of each other, which reads as one sitting.
                  {delays.length > 0 ? ' Let the relayer send each at a random moment.' : ' Claim them at different times.'}
                </p>
              )}
            </ByPart>
          )}
        </>
      )}

      {waiting.length > 0 && (
        <ul className="list" data-testid="waiting">
          {waiting.map((w) => (
            <li key={w.id}>
              <span className="muted">…</span>
              <span className="grow small">
                {round.parts > 1 ? `Part ${Number(w.unit.split(':')[1]) + 1}: held` : 'Held'} by the relayer for <Addr address={w.to} />, to be sent by {when(w.by)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {done.length > 0 && (
        <ul className="list" data-testid="done">
          {done.map((d) => (
            <li key={d.hash}>
              <span className="yes">✓</span>
              <span className="grow small">
                Claimed to <Addr address={d.to} />
              </span>
              <Tx hash={d.hash} label="Transaction" />
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ refund

/// A failed round pays each wallet back what it paid, to itself. The call
/// needs no proof and no ticket key, only the wallet's address, and anyone
/// may send it; here the connected wallet sends its own.
function RefundPanel({ round, reload }: { round: RoundView; reload: () => void }) {
  const { session } = useWallet()
  const toast = useToast()
  const address = session?.address
  const [owed, setOwed] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ tickets: number; hash: string } | null>(null)
  useEffect(() => {
    setOwed(null)
    setDone(null)
    if (!address) return
    let live = true
    void ticketsBoughtBy(publicClient, network.shoal, round.id, address).then(
      (n) => live && setOwed(n),
      (e) => live && toast({ kind: 'bad', text: reason(e) }),
    )
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address, round.id])

  const take = async () => {
    if (!session || !owed) return
    setBusy(true)
    try {
      const hash = await actions.refund({ publicClient, wallet: session.wallet, shoal: network.shoal }, round.id, session.address)
      setDone({ tickets: owed, hash })
      setOwed(0)
      toast({ kind: 'good', text: `${owed} ticket${owed === 1 ? '' : 's'} paid back.` })
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
      reload()
    }
  }

  return (
    <div className="card stack" data-testid="refund-panel">
      <h2>Take your tickets back</h2>
      <p className="muted">
        {round.wallets < round.minWallets ? (
          <span data-testid="too-few-wallets">
            Only {round.wallets} wallet{round.wallets === 1 ? '' : 's'} took tickets and this round needed {round.minWallets}.{' '}
          </span>
        ) : null}
        The buy was not made, so every ticket gets its{' '}
        <b className="num" style={{ color: 'var(--text)' }}>
          {amount(round.ticketSize, round.pay.decimals)} {round.pay.symbol}
        </b>{' '}
        back, to the wallet that bought it.
      </p>

      {!session ? (
        <NeedWallet what="take your tickets back" />
      ) : owed === null ? (
        <p className="muted">Checking what this wallet paid…</p>
      ) : owed === 0 ? (
        !done && (
          <div className="note" data-testid="refund-none">
            This wallet has nothing to take back here: it bought no tickets in this round, or was already paid back.
          </div>
        )
      ) : (
        <>
          <div className="note" data-testid="ticket-status">
            This wallet bought <b>{owed}</b> ticket{owed === 1 ? '' : 's'} here. {owed === 1 ? 'It comes' : 'They come'} back in one transaction.
          </div>
          <button type="button" className="btn primary big wide" onClick={() => void take()} disabled={busy} data-testid="refund">
            <Busy busy={busy}>{busy ? 'Sending…' : 'Take my tickets back'}</Busy>
          </button>
          <p className="hint" data-testid="refund-amount">
            {amount(round.ticketSize * BigInt(owed), round.pay.decimals)} {round.pay.symbol} goes to <Addr address={session.address} />.
          </p>
        </>
      )}
      {done && (
        <ul className="list" data-testid="done">
          <li>
            <span className="yes">✓</span>
            <span className="grow small">
              {done.tickets} ticket{done.tickets === 1 ? '' : 's'} paid back to this wallet
            </span>
            <Tx hash={done.hash} label="Transaction" />
          </li>
        </ul>
      )}
      <p className="hint" data-testid="refund-anyone">
        No ticket key or proof is needed. Anyone can send this call for any wallet that paid, and the money still goes to that wallet.
      </p>
    </div>
  )
}

// ----------------------------------------------------------------- privacy

function PrivacyPanel({ round, state }: { round: RoundView; state: RoundView['state'] }) {
  const binding = useRosterBinding(round)
  const left = claimsInAll(round) - round.spent
  // What the observer below measured for this round, once it has been run.
  const [seen, setSeen] = useState<Observation | null>(null)
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`
  return (
    <div className="card stack">
      <h3>What the chain shows</h3>
      {state === 'Bought' && (
        <div className="note">
          A claim hides among <b>{round.tickets}</b> tickets, paid for by <b>{round.wallets}</b> wallet{round.wallets === 1 ? '' : 's'}. <b>{round.spent}</b>{' '}
          {round.parts > 1 ? `of its ${claimsInAll(round)} claims are made` : round.spent === 1 ? 'is claimed' : 'are claimed'}
          {left > 0 ? (
            <>
              ; the other <b>{left}</b> wait for their holders
            </>
          ) : null}
          . {round.tickets < 5 ? 'With so few tickets there is little to hide in.' : round.spent === 0 ? 'The first claims stand out in time; there is no hurry.' : ''}
        </div>
      )}
      <div className="scroll-x">
        <table className="see">
          <thead>
            <tr>
              <th>Fact</th>
              <th>Public?</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Which wallets paid, and for how many tickets</td>
              <td className="shown">Yes</td>
            </tr>
            <tr>
              <td>The one buy, its price, the share per ticket</td>
              <td className="shown">Yes</td>
            </tr>
            <tr>
              <td>Which addresses received tokens</td>
              <td className="shown">Yes</td>
            </tr>
            <tr>
              <td>Which paying wallet stands behind a receiving address</td>
              <td className="kept" data-testid="behind-receiver">
                A guess among the round's tickets
                {seen && seen.receivers.length > 0 && (
                  <span data-testid="behind-receiver-measured" style={{ display: 'block', fontWeight: 500 }}>
                    Measured here:{' '}
                    {seen.bestGuess !== null
                      ? `the best guess is right ${pct(seen.bestGuess)} of the time by wallet (blind: ${pct(1 / Math.max(1, seen.payers.length))})${seen.bestGuessByGroup !== null ? ` and ${pct(seen.bestGuessByGroup)} by owner group (blind: ${pct(1 / Math.max(1, seen.groups.length))})` : ''}`
                      : 'nothing is left to guess'}
                    {seen.linked > 0
                      ? `; ${seen.linked} of ${seen.receivers.length} receiving address${seen.receivers.length === 1 ? '' : 'es'} tied outright by how they were used`
                      : ''}
                    .
                  </span>
                )}
              </td>
            </tr>
            <tr>
              <td>Which ticket a claim spent</td>
              <td className="kept">No</td>
            </tr>
            {round.parts > 1 && (
              <tr data-testid="see-parts">
                <td>Which claims are parts of the same ticket</td>
                <td className="kept">No, unless they go to one address</td>
              </tr>
            )}
            {round.invitations > 0 && (
              <tr data-testid="see-invitations">
                <td>Which invitation a paying wallet used, and so who was invited</td>
                <td className="kept">No; the {binding ? "roster's keeper" : 'opener'} knows whom each code came from</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {state === 'Failed' && (
        <div className="note" data-testid="failed-privacy">
          This round bought nothing, so there are no claims. Each wallet is paid back to itself, which shows nothing new.
        </div>
      )}
      {state === 'Bought' && round.spent > 0 && <ObserverView round={round} seen={seen} setSeen={setSeen} />}
      <p className="small muted">
        Green is what stays with the holder; what is public is public by design. <a href="#/how">The full privacy model</a>, with what can still give you away.
      </p>
    </div>
  )
}

const TIES: Partial<Record<Clue['kind'], string>> = {
  'paid-to-a-payer': 'paid to a wallet that bought tickets',
  'sent-by-a-payer': 'the paying wallet sent the claim itself',
  'token-moved': 'the token was later moved between the two',
  'token-moved-through': 'the token went back to the wallet through one address in between',
  'used-before': 'the address was not new when it was paid',
  'shares-a-funder': 'its first coin came from the address that also funded the wallet',
  'paid-in-other-rounds': 'the same address was paid in other rounds, and only this wallet paid in all of them',
}
const LEADS: Partial<Record<Clue['kind'], string>> = {
  'used-before': 'not a new address when it was paid',
  'shares-a-funder': 'first funded by an address that also funded paying wallets, which ties it only if that address is not a busy one',
  'paid-in-other-rounds': 'paid in other rounds too, which leaves only the wallets that paid in all of them',
  'bought-in-other-rounds': 'bought tickets itself in another round',
  'same-destination': 'sent the token to the same address as another receiving address',
  'own-sender': 'claimed without a relayer, from an address of its own',
  'in-a-burst': 'paid within two minutes of other payouts',
  'soon-after-the-buy': 'paid within an hour of the sale closing, or of claims opening where the round held them back',
  'several-tickets': 'took several tickets, which fewer wallets could have held',
  'relayer-took-part': 'its relayer opened the round or bought tickets in it',
  'rare-choice': 'set apart by how the claim was sent: a relayer, or a choice about the gift, that few claims share',
  'same-amounts': 'paid with exactly the same fee and gift as another receiving address, amounts that few claims carry',
}

/// The attacker's side: what someone who only watches the chain can work out about this round, worked out here.
function ObserverView({ round, seen, setSeen }: { round: RoundView; seen: Observation | null; setSeen: (o: Observation | null) => void }) {
  const [busy, setBusy] = useState(false)
  const [step, setStep] = useState<{ text: string; done: number; of: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
  // The seconds since the observer was started, counted while it works.
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!busy) return
    const from = Date.now()
    setElapsed(0)
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - from) / 1000)), 1_000)
    return () => window.clearInterval(timer)
  }, [busy])
  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      setSeen(
        await observe(publicClient, network.shoal, round.id, {
          onProgress: (p) => setStep({ text: p.step, done: p.done, of: p.of }),
          // A local test node can stop answering when asked about old state by several requests at once; a real node does not.
          ...(network.key === 'local' ? { concurrency: 1 } : {}),
        }),
      )
    } catch (e) {
      setError(reason(e))
    } finally {
      setBusy(false)
      setStep(null)
    }
  }
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
  const tied = seen?.receivers.filter((r) => r.linkedTo) ?? []
  // Leads on addresses the chain does not tie to a wallet, counted by kind.
  const counted = new Map<string, number>()
  for (const r of seen?.receivers ?? [])
    if (!r.linkedTo) for (const k of new Set(r.clues.filter((c) => LEADS[c.kind]).map((c) => LEADS[c.kind]!))) counted.set(k, (counted.get(k) ?? 0) + 1)
  const leads = [...counted.entries()]
  // Owner groups worth a line of their own: more than one wallet, or funded by somebody in the round.
  const groups = (seen?.groups ?? []).map((g, i) => ({ g, i })).filter(({ g }) => g.wallets.length > 1 || (g.role !== null && g.role !== 'payer'))
  const roles = { opener: "the round's opener", runner: "the round's runner", relayer: 'a relayer that sent claims', payer: 'one of its own wallets' }
  // Claims set apart by how they were sent, one line each, with addresses cut short.
  const apart = (seen?.receivers ?? []).flatMap((r) =>
    r.clues.filter((c) => c.kind === 'rare-choice').map((c) => ({ address: r.address, text: clueText(c).replace(/0x[0-9a-fA-F]{40}/g, (a) => short(a)) })),
  )
  return (
    <div className="stack" style={{ gap: 8 }}>
      <button type="button" className="btn small" onClick={() => void run()} disabled={busy} data-testid="observe">
        <Busy busy={busy}>Try to join the two lists</Busy>
      </button>
      {busy && step && (
        <div className="stack" style={{ gap: 6 }}>
          <p className="small" style={{ margin: 0 }} data-testid="observe-progress" aria-live="polite">
            Step {Math.min(step.done + 1, step.of)} of {step.of}: {step.text}…{' '}
            <span className="muted num" data-testid="observe-elapsed" aria-hidden="true">
              {elapsed} s
            </span>
          </p>
          <div className="bar thin" aria-hidden="true">
            <i style={{ width: `${(Math.min(step.done + 1, step.of) / step.of) * 100}%` }} />
          </div>
          <p className="hint" style={{ margin: 0 }}>
            This reads every payout from the chain; a large round takes about a minute.
          </p>
        </div>
      )}
      <p className="hint">Plays the observer against this round with public data only: funding, senders, timing, and what each receiving address did next.</p>
      {error && <p className="bad small">{error}</p>}
      {seen && (
        <div className="note" data-testid="observe-result">
          <p className="verdict" style={{ margin: 0 }} data-testid="observe-verdict">
            <span className="num">{seen.linked}</span> of <span className="num">{seen.receivers.length}</span> receiving address{seen.receivers.length === 1 ? '' : 'es'} can be
            tied to a paying wallet
          </p>
          {seen.bestGuess !== null && (
            <p style={{ margin: '8px 0 0' }} data-testid="observe-guess">
              For the rest, the best guess at the paying wallet is right <b>{pct(seen.bestGuess)}</b> of the time, where a blind guess among the {seen.payers.length} wallets is
              right {pct(1 / Math.max(1, seen.payers.length))}
              {seen.bestGuessByGroup !== null && (
                <>
                  ; the best guess at the owner group is right <b>{pct(seen.bestGuessByGroup)}</b>, where a blind guess among the {seen.groups.length} group
                  {seen.groups.length === 1 ? '' : 's'} is right {pct(1 / Math.max(1, seen.groups.length))}
                </>
              )}
              .
            </p>
          )}
          <details className="more" style={{ marginTop: 10 }} data-testid="observe-all">
            <summary>Everything the observer found</summary>
            <p className="small" style={{ margin: '8px 0 0' }} data-testid="observe-receivers">
              {seen.summary.receivers}
            </p>
            <p className="small" style={{ margin: '4px 0 0' }} data-testid="observe-headline">
              <b>{seen.summary.headline}</b>
            </p>
            {tied.length > 0 && (
              <ul className="small" style={{ margin: '8px 0 0', paddingLeft: 18 }}>
                {tied.map((r) => (
                  <li key={r.address}>
                    <Addr address={r.address} /> is <Addr address={r.linkedTo!} />:{' '}
                    {[...new Set(r.clues.filter((c) => TIES[c.kind] && !(c.kind === 'shares-a-funder' && c.busy)).map((c) => TIES[c.kind]!))].join('; ')}.
                  </li>
                ))}
              </ul>
            )}
            <p className="small" style={{ margin: '8px 0 0' }} data-testid="observe-groups">
              <b>Addresses are not people.</b> {seen.summary.groups} {seen.summary.relations.join(' ')}
            </p>
            {groups.length > 0 && (
              <ul className="small" style={{ margin: '4px 0 0', paddingLeft: 18 }} data-testid="observe-group-list">
                {groups.map(({ g, i }) => (
                  <li key={i}>
                    {plural(g.wallets.length, 'wallet')} with {plural(g.tickets, 'ticket')}
                    {g.funder ? (
                      <>
                        , first funded by <Addr address={g.funder} />
                      </>
                    ) : (
                      ', funded by one another'
                    )}
                    {g.role ? ` (${roles[g.role]})` : ''}
                  </li>
                ))}
              </ul>
            )}
            {seen.splits.claims > 0 && (
              <p className="small" style={{ margin: '8px 0 0' }} data-testid="observe-splits">
                <b>Choices that split the crowd.</b> Of {plural(seen.splits.claims, 'claim')}:{' '}
                {seen.splits.byRelayer.map((x, i) => (
                  <span key={x.relayer ?? 'direct'}>
                    {i > 0 && ', '}
                    {x.claims}{' '}
                    {x.relayer ? (
                      <>
                        through relayer <Addr address={x.relayer} />
                      </>
                    ) : (
                      'sent directly'
                    )}
                  </span>
                ))}
                ; {seen.splits.byGift.map((x) => `${x.claims} ${x.gift ? 'with' : 'without'} a gift of coin`).join(', ')}.
                {seen.splits.byAmounts.length > 0 &&
                  ` The relayed claims carry ${plural(seen.splits.byAmounts.length, 'different pair')} of fee and gift; claims that share a pair few others carry are listed as a lead.`}
              </p>
            )}
            {apart.length > 0 && (
              <ul className="small" style={{ margin: '4px 0 0', paddingLeft: 18 }} data-testid="observe-split-leads">
                {apart.map((x) => (
                  <li key={`${x.address}${x.text}`}>
                    <Addr address={x.address} />: {x.text}
                  </li>
                ))}
              </ul>
            )}
            {leads.length > 0 && (
              <>
                <p className="small" style={{ margin: '8px 0 0' }}>
                  Leads that tie nothing by themselves, but that an observer would follow:
                </p>
                <ul className="small" style={{ margin: '4px 0 0', paddingLeft: 18 }} data-testid="observe-leads">
                  {leads.map(([text, n]) => (
                    <li key={text}>
                      {n} address{n === 1 ? '' : 'es'}: {text}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {seen.parts && (
              <p className="small" style={{ margin: '8px 0 0' }} data-testid="observe-parts">
                {seen.parts}
              </p>
            )}
            <p className="small muted" style={{ margin: '8px 0 0' }}>
              Not looked at: {seen.notChecked.join(' ')} And anything off the chain.
            </p>
          </details>
        </div>
      )}
    </div>
  )
}

// ------------------------------------------------------------------- audit

function AuditPanel({ id }: { id: bigint }) {
  const [checks, setChecks] = useState<Check[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = async () => {
    setBusy(true)
    setError(null)
    try {
      setChecks((await auditRound(publicClient, network.shoal, id)).checks)
    } catch (e) {
      setError(reason(e))
    } finally {
      setBusy(false)
    }
  }
  const failed = checks?.filter((c) => !c.ok).length ?? 0
  return (
    <div className="card stack" data-testid="audit-panel">
      <h3>Check the round yourself</h3>
      <p className="muted small">Your browser rebuilds the round from the contract and sets what the contract owes against what it holds. No server is asked.</p>
      <button type="button" className="btn" onClick={() => void run()} disabled={busy} data-testid="audit">
        <Busy busy={busy}>{checks ? 'Check again' : 'Run the checks'}</Busy>
      </button>
      {error && <div className="note bad">{error}</div>}
      {checks && (
        <>
          <div className={`note ${failed === 0 ? 'good' : 'bad'}`} data-testid="audit-result">
            {failed === 0 ? `All ${checks.length} checks passed.` : `${failed} of ${checks.length} checks failed.`}
          </div>
          <div>
            {checks.map((c) => (
              <div key={c.name} className={`check ${c.ok ? '' : 'no'}`}>
                <span className="mark">{c.ok ? '✓' : '!'}</span>
                <div>
                  <b>{c.name}</b>
                  <p>{c.detail}</p>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
