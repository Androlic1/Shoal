import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { erc20Abi, type Address } from 'viem'
import { auditRound, type Check } from '../../../sdk/src/audit'
import { shoalAbi } from '../../../sdk/src/abi'
import * as actions from '../../../sdk/src/actions'
import { ACTION_CLAIM, MAX_TICKETS_PER_CALL, RUNNER_TIME } from '../../../sdk/src/constants'
import { findTickets, identityFromSeed, invitationCode, invitationIdentity, nextCommitments, parseInvitationCodes, type OwnedTicket, type Vault } from '../../../sdk/src/keys'
import { estimateBuy, readSealedLaunch, type SealedLaunch } from '../../../sdk/src/openfour'
import { invitationNullifier, proveInvitation, proveSpend, spendNullifier } from '../../../sdk/src/proof'
import { relayRequest, type Held, type RelayInfo, type RelayQuote } from '../../../sdk/src/relay'
import { claimsInAll, invitationUsedBy, isInvited, partOpensAt, partShare, parseWallets, readInvitations, readPayouts, ticketsBoughtBy } from '../../../sdk/src/round'
import { clueText, observe, type Clue, type Observation } from '../../../sdk/src/observer'
import { WalletModal } from '../components/Header'
import { Addr, Busy, Copy, StatePill, TokenBadge, Tx, useToast } from '../components/ui'
import { ARTIFACTS, network } from '../config'
import { publicClient } from '../lib/chain'
import { amount, duration, readAddress, reason, short, span, when } from '../lib/format'
import { liveState, useNow, useRound, type RoundView } from '../lib/hooks'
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
              <div>
                <span>{round.parts > 1 ? 'Parts claimed' : 'Claimed'}</span>
                <b className="num" data-testid="claimed-count">
                  {round.spent} of {claimsInAll(round)}
                </b>
              </div>
            </>
          )}
        </div>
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
            Invited wallets only: {round.invited} invited. No other wallet can buy a ticket in this round
            {state === 'Open' ? '; its opener can add wallets while tickets are sold, and cannot take one off.' : '.'}
          </p>
        )}
        {round.invitations > 0 && (
          <p className="small muted" data-testid="invitations-line">
            By invitation only: {round.invitations} private invitation{round.invitations === 1 ? '' : 's'}
            {round.invited > 0 ? ` and ${round.invited} wallet${round.invited === 1 ? '' : 's'} named by address` : ''}. A private invitation names no wallet: whoever holds one
            takes tickets from any wallet, and the chain shows that an invited person paid from that wallet, not which invitation it was
            {state === 'Open' ? '. The opener can give out more while tickets are sold, and cannot take one back.' : '.'}
          </p>
        )}
        {round.parts > 1 && (
          <p className="small muted" data-testid="parts-line">
            Shares are paid in {round.parts} equal parts, one every {span(round.partInterval)}
            {round.bought
              ? `: the first ${now >= Number(round.claimsOpenAt) ? 'since' : 'from'} ${when(round.claimsOpenAt)}, the last from ${when(partOpensAt(round, round.parts - 1))}.`
              : `, the first ${round.claimDelay > 0 ? `${span(round.claimDelay)} after the buy` : 'right after the buy'}.`}{' '}
            Nobody who backed this round can sell all of it at once, and each part can go to an address of its own.
          </p>
        )}
        {round.claimDelay > 0 && (
          <p className="small muted" data-testid="claim-delay-line">
            {round.bought
              ? now >= Number(round.claimsOpenAt)
                ? `Claims opened ${when(round.claimsOpenAt)}, ${span(round.claimDelay)} after the buy.`
                : `Claims open in ${duration(Number(round.claimsOpenAt) - now)}, at ${when(round.claimsOpenAt)}: this round keeps its shares for ${span(round.claimDelay)} after the buy.`
              : `Claims open ${span(round.claimDelay)} after the buy: until then nobody who backed this round can sell, and no claim comes right after the buy.`}
          </p>
        )}
        {round.runner && (
          <p className="small muted" data-testid="runner-line">
            The buy: for the first five minutes after the sale closes only this round's runner, <Addr address={round.runner} />, may make it; after that, anyone.
          </p>
        )}
        <SealedNote round={round} state={state} />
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

/// Shown when the token was launched with the SealedOpening module: nobody can
/// buy it on OpenFour before the one round its opener named does.
function SealedNote({ round, state }: { round: RoundView; state: RoundView['state'] }) {
  const [sealed, setSealed] = useState<SealedLaunch | null>(null)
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
  if (!sealed) return null
  const symbol = round.tokenInfo.symbol
  const over = now >= Number(sealed.sealedUntil)
  const named = sealed.openingRound !== 0n
  const opening = named && sealed.openingRound === round.id
  const byOpener = sealed.opener.toLowerCase() === round.creator.toLowerCase()
  const mayName = !named && byOpener && state === 'Open' && !over && session?.address.toLowerCase() === sealed.opener.toLowerCase()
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
  const text = opening
    ? round.bought
      ? `${symbol} was launched sealed, and this round made its first buy: nobody could buy it on OpenFour before these tickets did.`
      : !over && (state === 'Open' || state === 'Ready')
        ? `${symbol} was launched sealed and this is its opening round, named on chain and not changeable. Until this round buys, or until ${when(sealed.sealedUntil)}, OpenFour refuses every other buy, any other round included, so nobody gets in ahead of these tickets.`
        : state === 'Failed'
          ? `${symbol} was launched sealed with this round as its opening round. The round did not buy, and no other round can take its place: the token ${over ? `opened to everyone on ${when(sealed.sealedUntil)}` : `opens to everyone on ${when(sealed.sealedUntil)}`}.`
          : `${symbol} was launched sealed with this round as its opening round. The seal ended on ${when(sealed.sealedUntil)}.`
    : named
      ? `${symbol} was launched sealed, and its first buy belongs to round ${sealed.openingRound} alone. This is not that round: ${sealed.opened || over ? 'it buys like any other now that trading is open' : `it cannot buy until round ${sealed.openingRound} has bought or ${when(sealed.sealedUntil)} has passed`}.`
      : over
        ? `${symbol} was launched sealed and no opening round was named. The seal ended on ${when(sealed.sealedUntil)}.`
        : `${symbol} was launched sealed, and its launcher has not named an opening round yet. Until one is named no round can buy, this one included; the token opens to everyone on ${when(sealed.sealedUntil)}. Do not count on this round making the first buy before it is named here.`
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
      {mayName && (
        <div style={{ marginTop: 8 }}>
          <button type="button" className="btn small" onClick={() => void name()} disabled={busy} data-testid="name-opening-round">
            <Busy busy={busy}>{busy ? 'Sending…' : 'Name this round as the opening round'}</Busy>
          </button>{' '}
          <span className="small muted">This can be done once and cannot be undone. Only the named round can make the token's first buy.</span>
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
      <p className="muted small">Your tickets are found with your ticket key. One signature brings it back; it costs nothing and sends nothing to the chain.</p>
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
    const ask = () =>
      void estimateBuy(publicClient, network.registry, round.token, round.ticketSize * BigInt(ticketCount), network.shoal).then((q) => {
        if (live) setQuote(q === null ? null : q / BigInt(ticketCount))
      })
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
          toast({ kind: 'bad', text: "Your invitation code is not on this round's list. Send the code to the round's opener and ask to be added." })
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
      <p className="muted">Every ticket is the same size, so no ticket stands out. Take more tickets for a bigger share.</p>
      {round.maxPerWallet > 0 && (
        <p className="hint" data-testid="wallet-limit">
          One wallet may take at most {round.maxPerWallet} ticket{round.maxPerWallet === 1 ? '' : 's'} in this round{session ? `; yours has ${taken}` : ''}.
        </p>
      )}
      {listed && session && onList !== null && !byInvitation && (
        <div className={onList ? 'note good' : 'note warn'} data-testid="invited-status">
          {onList
            ? 'This wallet is invited to this round.'
            : 'This wallet is not invited to this round, so it cannot buy a ticket here. Only the round\u2019s opener can add a wallet to the list.'}
        </div>
      )}
      {byInvitation && session && (
        <div className="note stack" data-testid="invitation-status">
          <div>
            This round is by invitation. A private invitation names no wallet: if the opener has your invitation code on the round's list, this wallet can take tickets with it, and
            the chain will show only that some invited person paid from this wallet.
          </div>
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
              Your invitation code is not on this round's list. Send it to the round's opener and ask to be added:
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
              An invitation belongs to the ticket key it was made with. To pay from this wallet with an invitation made by another, paste that invitation's key here; the
              Invitations page of the other wallet shows it.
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
              <button type="button" onClick={() => setCount(n - 1)} disabled={n <= 1 || busy !== null} aria-label="One ticket fewer">
                −
              </button>
              <output data-testid="count">{n}</output>
              <button type="button" onClick={() => setCount(n + 1)} disabled={n >= room || busy !== null} aria-label="One ticket more">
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
      <p className="muted">
        The sale is closed. {round.runner ? 'The contract' : 'Anyone may press the button: the contract'} sends the whole pot to OpenFour in one buy and takes nothing for itself.
        Whoever makes the buy cannot change the price limit or where the tokens go.
      </p>
      {round.runner && (
        <p className="note" data-testid="runner-note">
          {runnersTime
            ? `Until ${when(openToAll)} only this round's runner (${short(round.runner)}) may make the buy, so that nobody can wrap it in a trade of their own. After that, anyone may.`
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
          {offer.private && (
            <p className="hint">
              A buy that waits in the public mempool can be stepped in front of, up to the price limit. The relayer hands this one straight to block builders, so it is first seen
              inside its block.
            </p>
          )}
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
  if (!session || session.address.toLowerCase() !== round.creator.toLowerCase()) return null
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
      <p className="muted small">
        You opened this round, so you can add to its lists while tickets are sold. Nothing can be taken off again. A wallet named by address is public for good; a private
        invitation is a code its holder sent you, and names no wallet.
      </p>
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

/// A relayer's fee as a share of what the claim pays, in words: "1.2%".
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

function SpendPanel({ round, tickets, reload }: { round: RoundView; tickets: bigint[]; reload: () => void }) {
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
  const [later, setLater] = useState(false)
  const [within, setWithin] = useState(0)
  const [waiting, setWaiting] = useState<Waiting[]>([])
  const [giftQuote, setGiftQuote] = useState<RelayQuote | null>(null)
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
  const delay = later && delays.length > 0 ? (delays.find(([s]) => s === within) ?? delays[0]!) : null

  // Ask what became of the requests a relayer holds. The timer outlives renders; it reads the latest of everything through a ref.
  const settle = useRef<(w: Waiting, h: Held) => void>(() => undefined)
  settle.current = (w, h) => {
    if (h.state === 'waiting') return
    setWaiting((all) => all.filter((x) => x.id !== w.id))
    if (h.state === 'sent' && h.hash) {
      const hash = h.hash
      markSpent(w.unit)
      setDone((d) => (d.some((x) => x.hash === hash) ? d : [...d, { unit: w.unit, to: w.to, hash }]))
      toast({ kind: 'good', text: 'The relayer sent a claim it was holding.' })
      reload()
    } else {
      toast({ kind: 'bad', text: `The relayer did not send the request it was holding: ${h.error ?? 'no reason given'} The ticket is still yours.` })
    }
  }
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
          () => undefined,
        )
    }, 3000)
    return () => clearInterval(timer)
  }, [holding, relayer])
  useEffect(() => {
    let live = true
    setGiftQuote(null)
    if (giftOn && relayer)
      void relayer.quote(round, 'claim', true, part).then(
        (q) => live && setGiftQuote(q),
        () => undefined,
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
        // The price of a gift moves with the token's; ask again right before signing.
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
          setWaiting((all) => [...all, { unit: u.key, to, id: h.id, by: h.by }])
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
          <p className="hint">
            Each part is claimed on its own, with its own proof, and can go to an address of its own. Nothing on the chain says that two parts came from one ticket, or which wallet
            paid for it.
          </p>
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
          <b>Claims open in {duration(roundOpensIn)}</b>, at {when(round.claimsOpenAt)}. This round keeps every share for {span(round.claimDelay)} after its buy, so nobody who
          backed it can sell before then and no claim comes right after the buy. Your tickets lose nothing by waiting.
        </div>
      ) : (
        opensIn > 0 && (
          <div className="note" data-testid="next-part">
            <b>The next part opens in {duration(opensIn)}</b>, at {when(nextOpens)}. What is open you have claimed; the rest of your share waits here and loses nothing by waiting.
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
              This network node does not serve the round's history, so the page cannot tell which of your tickets were paid out from another device. It does not ask the node about
              your tickets one by one: that question would show the node which tickets are yours. A ticket that is already paid out is refused when you try it.
            </p>
          )}

          {left.length > 0 && (
            <>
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
                  <p className="muted small">
                    Every claim goes to a wallet of its own, made here in your browser. Nothing ties those wallets to each other or to the wallet that paid, as long as you do not
                    move their tokens together afterwards.
                  </p>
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
                        {separate.slice(0, n).map((f, i) => (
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
                      <p className="muted small">A new wallet is made here, in your browser. It has no history, so nothing ties it to the wallet that paid.</p>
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
                  <b>This shows the link.</b> The tokens would land on the wallet that is connected now. If it is the wallet that paid for the tickets, anyone can see that the
                  payer and the holder are the same.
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
                        The relayer sends the transaction and pays its network fee. For that it keeps{' '}
                        <b data-testid="fee-share">{plainQuote ? `${amount(plainQuote.fee, decimals)} ${sym}, ${percent(plainQuote.fee, share)}` : '…'}</b> of each{' '}
                        {round.parts > 1 ? "claim's part" : "ticket's share"}
                        {round.parts > 1 ? '; its network fee is the same for a part as for a whole share, so it weighs more against a part' : ''}. It cannot change where the rest
                        goes: your proof names the address.
                      </>
                    )}
                    {relayer.kind === 'built-in' && ' On this test network the relayer runs inside this page, with a published test key.'}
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
                          ? `Without it the address holds tokens but no ${network.currency}, and sending ${network.currency} to it from your own wallet would tie the two together.`
                          : gifted
                            ? `The relayer adds ${amount(gifted.gift)} ${network.currency} to ${dest === 'separate' ? 'each claim' : 'the first claim'} and takes ${amount(extra, decimals)} ${sym} more for it, ${percent(extra, share)} of the claim: ${percent(gifted.fee, share)} with its fee. The address can then move or sell its tokens without ever being funded by you.`
                            : giftQuote
                              ? `The relayer cannot price a gift for this token right now, so none will be added.`
                              : 'Asking the relayer for its price…'}
                      </span>
                    </span>
                  </label>
                )}
                {delays.length > 0 && (
                  <label className="opt">
                    <input type="checkbox" checked={later} onChange={(e) => setLater(e.target.checked)} data-testid="later" />
                    <span>
                      Send at a random moment within{' '}
                      <select value={delay ? delay[0] : delays[0]![0]} onChange={(e) => setWithin(Number(e.target.value))} disabled={!later} data-testid="later-within">
                        {delays.map(([s, name]) => (
                          <option key={s} value={s}>
                            {name}
                          </option>
                        ))}
                      </select>
                      <span className="hint" style={{ display: 'block', marginTop: 2 }} data-testid="later-terms">
                        {later
                          ? `The relayer checks the request now and sends it at a moment it picks at random, so the time of the transaction is not the time you were here. Each ticket gets its own moment.${relayer?.kind === 'built-in' ? ' On this test network the relayer is this page: keep it open until then.' : ' You can close the page.'}`
                          : 'A transaction sent now tells a watcher when you were here; sent a minute after the buy, it stands out.'}
                      </span>
                    </span>
                  </label>
                )}
                {via === 'direct' && dest !== 'self' && (
                  <div className="note warn" style={{ marginTop: 8 }}>
                    Your connected wallet will appear on chain as the sender of this claim, next to the address it pays. Use a relayer if that wallet is the one that paid for the
                    tickets.
                  </div>
                )}
              </div>

              {unspent.length > 1 && (
                <div className="row between">
                  <span className="label" style={{ margin: 0 }}>
                    {round.parts > 1 ? 'How many claims now' : 'How many tickets now'}
                  </span>
                  <div className="stepper">
                    <button type="button" onClick={() => setCount(n - 1)} disabled={n <= 1 || busy !== null} aria-label="One fewer">
                      −
                    </button>
                    <output>{n}</output>
                    <button type="button" onClick={() => setCount(n + 1)} disabled={n >= unspent.length || busy !== null} aria-label="One more">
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
                  All {n} go to one address, so they can be seen to belong together. For the least to see, send each to an address of its own.
                </p>
              )}
              {n > 1 && dest === 'separate' && !delay && (
                <p className="hint" data-testid="burst-hint">
                  Sent one after another now, these claims land within a minute of each other, which a watcher can read as one sitting.
                  {delays.length > 0 ? ' Let the relayer send each at a random moment to pull them apart.' : ' Claim them at different times to pull them apart.'}
                </p>
              )}
            </>
          )}
        </>
      )}

      {waiting.length > 0 && (
        <ul className="list" data-testid="waiting">
          {waiting.map((w) => (
            <li key={w.id}>
              <span className="muted">…</span>
              <span className="grow small">
                Held by the relayer for <Addr address={w.to} />, to be sent by {new Date(w.by * 1000).toLocaleTimeString()}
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
            This wallet has nothing to take back here: it bought no tickets in this round, or it has already been paid back.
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
        This needs no ticket key and no proof, only the wallet that paid. Anyone can send the same call for any wallet that bought tickets, and the money still goes to that wallet
        and nowhere else.
      </p>
    </div>
  )
}

// ----------------------------------------------------------------- privacy

function PrivacyPanel({ round, state }: { round: RoundView; state: RoundView['state'] }) {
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
          {round.parts > 1 ? `of ${claimsInAll(round)} parts claimed so far` : 'claimed so far'}, <b>{left}</b> to go.{' '}
          {round.tickets < 5 ? 'With so few tickets there is little to hide in.' : round.spent === 0 ? 'The first claims stand out in time; there is no hurry.' : ''}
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
              <td className="yes">Yes</td>
            </tr>
            <tr>
              <td>The one buy, its price, the share per ticket</td>
              <td className="yes">Yes</td>
            </tr>
            <tr>
              <td>Which addresses received tokens</td>
              <td className="yes">Yes</td>
            </tr>
            <tr>
              <td>Which paying wallet stands behind a receiving address</td>
              <td className="no" data-testid="behind-receiver">
                A guess among the round's tickets
                {seen && seen.receivers.length > 0 && (
                  <span data-testid="behind-receiver-measured" style={{ display: 'block', fontWeight: 500 }}>
                    Measured here:{' '}
                    {seen.bestGuess !== null
                      ? `the best guess is right ${pct(seen.bestGuess)} of the time by wallet${seen.bestGuessByGroup !== null ? ` and ${pct(seen.bestGuessByGroup)} by owner group` : ''}`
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
              <td className="no">No</td>
            </tr>
            {round.parts > 1 && (
              <tr data-testid="see-parts">
                <td>Which claims are parts of the same ticket</td>
                <td className="no">No, unless they go to one address</td>
              </tr>
            )}
            {round.invitations > 0 && (
              <tr data-testid="see-invitations">
                <td>Which invitation a paying wallet used, and so who was invited</td>
                <td className="no">No; the opener knows whom each code came from</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {state === 'Failed' && (
        <div className="note" data-testid="failed-privacy">
          This round bought nothing, so there are no claims. Each wallet is paid back what it paid, to itself: that shows nothing the ticket purchases did not show already.
        </div>
      )}
      {state === 'Bought' && round.spent > 0 && <ObserverView round={round} seen={seen} setSeen={setSeen} />}
      <p className="small muted">
        <a href="#/how">The full privacy model</a>, with what can still give you away.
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
}

/// The attacker's side: what someone who only watches the chain can work out about this round, worked out here.
function ObserverView({ round, seen, setSeen }: { round: RoundView; seen: Observation | null; setSeen: (o: Observation | null) => void }) {
  const [busy, setBusy] = useState(false)
  const [step, setStep] = useState<{ text: string; done: number; of: number } | null>(null)
  const [error, setError] = useState<string | null>(null)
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
        <p className="hint" data-testid="observe-progress" aria-live="polite">
          Step {Math.min(step.done + 1, step.of)} of {step.of}: {step.text}…
        </p>
      )}
      <p className="hint">
        Plays the observer against this round, with public data only: who first funded each paying wallet, who sent each claim, how and when, whether a receiving address was new
        and who funded it, whether it has done anything since, whether it shows up in other rounds, where it sent the token next, and how many tickets it took.
      </p>
      {error && <p className="bad small">{error}</p>}
      {seen && (
        <div className="note" data-testid="observe-result">
          <b>{seen.linked}</b> of <b>{seen.receivers.length}</b> receiving address{seen.receivers.length === 1 ? '' : 'es'} {seen.linked === 1 ? 'is' : 'are'} tied to a paying
          wallet by the chain itself.
          {seen.bestGuess !== null && (
            <span data-testid="observe-guess">
              {' '}
              For the rest, the best guess is right <b>{pct(seen.bestGuess)}</b> of the time by wallet
              {seen.bestGuessByGroup !== null && (
                <>
                  {' '}
                  and <b>{pct(seen.bestGuessByGroup)}</b> by owner group
                </>
              )}
              ; a blind guess among the {seen.payers.length} paying wallets would be right {pct(1 / Math.max(1, seen.payers.length))}.
            </span>
          )}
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
      <p className="muted small">
        Your browser reads every ticket from the contract, rebuilds the round's tree, and sets what the contract owes against what it holds. No server is asked.
      </p>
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
