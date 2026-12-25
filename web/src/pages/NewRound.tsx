import { useEffect, useMemo, useState } from 'react'
import { formatUnits, parseUnits, type Address } from 'viem'
import * as actions from '../../../sdk/src/actions'
import { MAX_INVITATIONS_PER_CALL, MAX_INVITES_PER_CALL, MAX_RELEASE_TIME, MAX_TICKETS } from '../../../sdk/src/constants'
import { parseInvitationCodes } from '../../../sdk/src/keys'
import { estimateBuy, readOpenFourToken, type OpenFourToken } from '../../../sdk/src/openfour'
import { parseWallets, readToken, type TokenInfo } from '../../../sdk/src/round'
import { WalletModal } from '../components/Header'
import { Busy, useToast } from '../components/ui'
import { network } from '../config'
import { publicClient } from '../lib/chain'
import { amount, readAddress, reason, short, span } from '../lib/format'
import { getRelayer } from '../lib/relayer'
import { useWallet } from '../lib/wallet'

const windows: [string, number][] = [
  ['2 min', 120],
  ['15 min', 900],
  ['1 hour', 3600],
  ['6 hours', 21600],
  ['1 day', 86400],
  ['3 days', 259200],
]
/// How long after the buy claims stay shut.
const delays: [string, number][] = [
  ['None', 0],
  ['1 hour', 3600],
  ['1 day', 86400],
  ['7 days', 604800],
]
/// In how many parts a share is released, and how long from one part to the next.
const partChoices = [1, 2, 3, 4, 6, 8]
const intervals: [string, number][] = [
  ['1 hour', 3600],
  ['1 day', 86400],
  ['7 days', 604800],
  ['30 days', 2592000],
]
const slips: [string, number][] = [
  ['2%', 2],
  ['5%', 5],
  ['10%', 10],
  ['20%', 20],
]

/// A decimal number cut to a length a person can read; never rounded up.
function tidy(n: string): string {
  const [whole = '0', frac = ''] = n.split('.')
  if (whole !== '0') return frac ? `${whole}.${frac.slice(0, 2)}`.replace(/\.?0+$/, '') : whole
  const first = frac.search(/[1-9]/)
  return first < 0 ? '0' : `0.${frac.slice(0, first + 6)}`.replace(/0+$/, '')
}

export function NewRound() {
  const { session } = useWallet()
  const toast = useToast()
  const [connect, setConnect] = useState(false)
  const [tokenText, setTokenText] = useState<string>(network.tokens[0]?.address ?? '')
  const [of, setOf] = useState<OpenFourToken | null>(null)
  const [info, setInfo] = useState<TokenInfo | null>(null)
  /// What tickets are paid in: the native coin, or the token's quote asset.
  const [pay, setPay] = useState<{ symbol: string; decimals: number }>({ symbol: network.currency, decimals: 18 })
  const [perWallet, setPerWallet] = useState('')
  const [walletsText, setWalletsText] = useState('')
  /// A relayer that makes buys, if there is one, and whether this round hands it the buy.
  const [runner, setRunner] = useState<{ address: Address; private: boolean } | null>(null)
  const [useRunner, setUseRunner] = useState(false)
  useEffect(() => {
    let live = true
    getRelayer()
      ?.info()
      .then(
        (i) => live && i.runsBuys && i.runner && setRunner({ address: i.runner, private: i.privateBuys === true }),
        () => undefined,
      )
    return () => {
      live = false
    }
  }, [])
  const [checking, setChecking] = useState(false)
  const [sizeText, setSizeText] = useState('0.002')
  const [minTickets, setMinTickets] = useState('3')
  const [maxTickets, setMaxTickets] = useState('100')
  const [commit, setCommit] = useState(900)
  const [slip, setSlip] = useState(10)
  const [quote, setQuote] = useState<bigint | null | undefined>(undefined)
  const [limitText, setLimitText] = useState('')
  const [busy, setBusy] = useState(false)
  const [claimDelay, setClaimDelay] = useState(0)
  const [invitedText, setInvitedText] = useState('')
  const invited = useMemo(() => parseWallets(invitedText), [invitedText])
  const [codesText, setCodesText] = useState('')
  const codes = useMemo(() => parseInvitationCodes(codesText), [codesText])
  const [parts, setParts] = useState(1)
  const [gap, setGap] = useState(86400)

  const typedToken = readAddress(tokenText)
  const token: Address | null = typedToken.address
  const size = useMemo(() => {
    try {
      const v = parseUnits(sizeText.trim() || '0', pay.decimals)
      return v > 0n ? v : null
    } catch {
      return null
    }
  }, [sizeText, pay.decimals])
  const min = /^\d+$/.test(minTickets) ? Number(minTickets) : NaN
  const max = /^\d+$/.test(maxTickets) ? Number(maxTickets) : NaN
  const countsOk = min >= 2 && max >= min && max <= MAX_TICKETS
  const cap = perWallet.trim() === '' ? 0 : /^\d+$/.test(perWallet.trim()) ? Number(perWallet.trim()) : NaN
  const capOk = cap === 0 || (cap >= 1 && cap <= MAX_TICKETS)
  const floor = walletsText.trim() === '' ? 0 : /^\d+$/.test(walletsText.trim()) ? Number(walletsText.trim()) : NaN
  // The contract's rule: fewer wallets must not be able to take every ticket,
  // or one wallet could fill the round, fail it and be paid back in full.
  const floorOk = floor === 0 || (floor >= 2 && cap >= 1 && cap * (floor - 1) < max)
  // A list must be clean, and no shorter than the fewest wallets the round needs.
  const listed = invited.wallets.length + codes.commitments.length
  const listShort = listed > 0 && Number.isFinite(floor) && floor > listed
  // The first transaction must already invite as many as the round needs wallets.
  const firstCall = Math.min(invited.wallets.length, MAX_INVITES_PER_CALL) + Math.min(codes.commitments.length, MAX_INVITATIONS_PER_CALL)
  const firstShort = !listShort && listed > 0 && Number.isFinite(floor) && floor > firstCall
  const invitedOk = invited.bad.length === 0 && codes.bad.length === 0 && !listShort && !firstShort && codes.commitments.length <= MAX_TICKETS
  const scheduleOk = parts === 1 || (parts - 1) * gap <= MAX_RELEASE_TIME

  // What OpenFour says about the token.
  useEffect(() => {
    setOf(null)
    setInfo(null)
    if (!token) return
    let live = true
    setChecking(true)
    Promise.all([readOpenFourToken(publicClient, network.registry, token), readToken(publicClient, token)])
      .then(async ([o, i]) => {
        const q = o.quote ? await readToken(publicClient, o.quote) : null
        if (!live) return
        setOf(o)
        setInfo(i)
        setPay(q ? { symbol: q.symbol, decimals: q.decimals } : { symbol: network.currency, decimals: 18 })
      })
      .catch(
        () =>
          live &&
          setOf({
            exists: false,
            tradable: false,
            nativeQuoted: false,
            quote: null,
            paused: false,
            phase: 'Unknown',
            name: '',
            symbol: '',
            presetId: 0n,
            antiSniper: false,
            reason: 'OpenFour could not be asked about this token.',
          }),
      )
      .finally(() => live && setChecking(false))
    return () => {
      live = false
    }
  }, [token])

  // OpenFour's price for one ticket when every ticket is taken. A larger pot
  // gets fewer tokens per ticket, so a limit under this figure holds at any
  // size the round can reach; one taken from the smallest pot would let
  // anyone make the round fail by filling it.
  useEffect(() => {
    setQuote(undefined)
    if (!token || !of?.tradable || !size || !countsOk) return
    let live = true
    void estimateBuy(publicClient, network.registry, token, size * BigInt(max), network.shoal).then((q) => live && setQuote(q === null ? null : q / BigInt(max)))
    return () => {
      live = false
    }
  }, [token, of?.tradable, size, max, countsOk])

  // The limit follows the quote until the owner types one.
  const suggested = quote ? (quote * BigInt(100 - slip)) / 100n : null
  const decimals = info?.decimals ?? 18
  const limit = useMemo(() => {
    if (limitText.trim() === '') return suggested
    try {
      const v = parseUnits(limitText.trim(), decimals)
      return v > 0n ? v : null
    } catch {
      return null
    }
  }, [limitText, suggested, decimals])

  const ready = token !== null && of?.tradable === true && size !== null && countsOk && capOk && floorOk && invitedOk && scheduleOk && limit !== null && limit > 0n

  const create = async () => {
    if (!session || !ready || !token || !size || !limit) return
    setBusy(true)
    try {
      const now = (await publicClient.getBlock()).timestamp
      const commitEnd = now + BigInt(commit)
      const { id, hash } = await actions.createRound(
        { publicClient, wallet: session.wallet, shoal: network.shoal },
        {
          token,
          ticketSize: size,
          minTokensPerTicket: limit,
          minTickets: min,
          maxTickets: max,
          commitEnd,
          executeEnd: commitEnd + 3600n,
          maxPerWallet: cap,
          minWallets: floor,
          ...(useRunner && runner ? { runner: runner.address } : {}),
          claimDelay,
          parts,
          partInterval: parts > 1 ? gap : 0,
          invited: invited.wallets,
          invitations: codes.commitments,
        },
      )
      toast({ kind: 'good', text: `Round ${id} is open.`, hash })
      window.location.hash = `#/round/${id}`
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="grid-2">
      <div className="card stack-l">
        <div>
          <h2>Open a round</h2>
          <p className="muted">Anyone can open a round for a token that is trading on OpenFour. Opening one gives you no say over it afterwards and no cut of it.</p>
        </div>

        <label className="field">
          <span>Token address</span>
          <input
            type="text"
            value={tokenText}
            onChange={(e) => setTokenText(e.target.value)}
            placeholder="0x…"
            spellCheck={false}
            className={typedToken.error ? 'bad' : ''}
            data-testid="token"
          />
          {typedToken.error && <div className="hint bad">{typedToken.error}</div>}
          {token && checking && <div className="hint">Asking OpenFour…</div>}
          {token && of && !checking && (
            <div className={`hint ${of.tradable ? 'good' : 'bad'}`} data-testid="token-status">
              {of.tradable ? `${of.symbol} (${of.name}) is trading on OpenFour, priced in ${pay.symbol}.` : of.reason}
              {of.tradable && of.antiSniper && ' It has an anti-sniper fee in its first blocks.'}
            </div>
          )}
          {network.tokens.length > 0 && (
            <div className="row" style={{ marginTop: 8 }}>
              {network.tokens.map((t) => (
                <button key={t.address} type="button" className="btn small ghost" onClick={() => setTokenText(t.address)} title={t.address}>
                  {t.note}
                </button>
              ))}
            </div>
          )}
        </label>

        <div className="grid-form">
          <label className="field">
            <span>Ticket size, in {pay.symbol}</span>
            <input type="text" inputMode="decimal" value={sizeText} onChange={(e) => setSizeText(e.target.value)} className={size ? '' : 'bad'} data-testid="size" />
            <div className="hint">Every ticket costs exactly this.</div>
          </label>
          <div>
            <span className="label">Tickets are sold for</span>
            <div className="seg">
              {windows.map(([text, s]) => (
                <button key={s} type="button" className={commit === s ? 'on' : ''} onClick={() => setCommit(s)}>
                  {text}
                </button>
              ))}
            </div>
            <div className="hint">Then anyone has one hour to make the buy.</div>
          </div>
          <label className="field">
            <span>Fewest tickets for the buy</span>
            <input type="text" inputMode="numeric" value={minTickets} onChange={(e) => setMinTickets(e.target.value)} className={min >= 2 ? '' : 'bad'} data-testid="min" />
            <div className="hint">At least 2. Below this the round pays everyone back. More tickets hide each claim better.</div>
          </label>
          <label className="field">
            <span>Most tickets</span>
            <input
              type="text"
              inputMode="numeric"
              value={maxTickets}
              onChange={(e) => setMaxTickets(e.target.value)}
              className={countsOk || !(min >= 2) ? '' : 'bad'}
              data-testid="max"
            />
            <div className="hint">Up to {MAX_TICKETS.toLocaleString('en-US')}. This caps the size of the one buy.</div>
          </label>
          <label className="field">
            <span>Most tickets per wallet (optional)</span>
            <input
              type="text"
              inputMode="numeric"
              value={perWallet}
              onChange={(e) => setPerWallet(e.target.value)}
              placeholder="no limit"
              className={capOk ? '' : 'bad'}
              data-testid="per-wallet"
            />
            <div className="hint">Stops one wallet from taking most of the round. Someone with many wallets can still take more, at the cost of funding each one.</div>
          </label>
          <label className="field">
            <span>Fewest wallets (optional)</span>
            <input
              type="text"
              inputMode="numeric"
              value={walletsText}
              onChange={(e) => setWalletsText(e.target.value)}
              placeholder="no rule"
              className={floorOk ? '' : 'bad'}
              data-testid="min-wallets"
            />
            <div className="hint">
              The buy is made only if at least this many different wallets took tickets; otherwise everyone is paid back. A claim hides among the round's buyers, so this sets the
              smallest crowd a holder accepts.
            </div>
            {floor >= 2 && !floorOk && (
              <div className="hint bad" data-testid="floor-needs-cap">
                This needs a limit per wallet small enough that {floor - 1} wallet{floor === 2 ? '' : 's'} cannot take all {Number.isFinite(max) ? max : ''} tickets.
              </div>
            )}
          </label>
        </div>

        <label className="field">
          <span>Invited wallets (optional)</span>
          <textarea
            rows={4}
            value={invitedText}
            onChange={(e) => setInvitedText(e.target.value)}
            placeholder="Leave empty for a round open to all. Otherwise one address per line, or separated by commas."
            spellCheck={false}
            className={invitedOk ? 'mono' : 'mono bad'}
            data-testid="invited"
          />
          <div className="hint">
            With a list, only these wallets can buy tickets. Where the first buy of a launch goes to a round, the race is for its tickets, and a list keeps bots from taking them
            before the people the round is meant for. You can add wallets while tickets are sold; a wallet is never taken off, and a round opened to all stays open to all.
          </div>
          {invitedText.trim() !== '' && (
            <div className={invited.bad.length > 0 || listShort ? 'hint bad' : 'hint'} data-testid="invited-count">
              {invited.wallets.length} wallet{invited.wallets.length === 1 ? '' : 's'} invited
              {invited.repeats > 0 ? `; ${invited.repeats} repeated ${invited.repeats === 1 ? 'entry' : 'entries'} left out` : ''}
              {invited.wallets.length > MAX_INVITES_PER_CALL ? `; a list this long is sent in ${Math.ceil(invited.wallets.length / MAX_INVITES_PER_CALL)} transactions` : ''}.
              {listShort && ` The round needs at least ${floor} wallets, so at least ${floor} must be invited, by address or by code.`}
            </div>
          )}
          {invited.bad.length > 0 && (
            <div className="hint bad" data-testid="invited-bad">
              Not an address:{' '}
              {invited.bad
                .slice(0, 5)
                .map((b) => `line ${b.line}, "${b.text}"`)
                .join('; ')}
              {invited.bad.length > 5 ? `; and ${invited.bad.length - 5} more` : ''}.
            </div>
          )}
        </label>

        <label className="field">
          <span>Private invitations (optional)</span>
          <textarea
            rows={3}
            value={codesText}
            onChange={(e) => setCodesText(e.target.value)}
            placeholder="shoal-invite-…, one per line or separated by commas."
            spellCheck={false}
            className={codes.bad.length > 0 ? 'mono bad' : 'mono'}
            data-testid="invitation-codes"
          />
          <div className="hint">
            A list of wallet addresses is public for good. A private invitation is not: each invited person makes a code on the <a href="#/invite">Invitations</a> page and sends it
            to you; paste the codes here. Whoever holds a listed code takes tickets from any wallet, and the chain shows only that an invited person paid from it, not which
            invitation it was. You still know whom each code came from. An invitation serves one wallet, up to the limit for one wallet. Both kinds of list can be used together,
            and you can add to either while tickets are sold.
          </div>
          {codesText.trim() !== '' && (
            <div className={codes.bad.length > 0 || listShort || firstShort ? 'hint bad' : 'hint'} data-testid="invitation-codes-count">
              {codes.commitments.length} private invitation{codes.commitments.length === 1 ? '' : 's'}
              {codes.repeats > 0 ? `; ${codes.repeats} repeated ${codes.repeats === 1 ? 'entry' : 'entries'} left out` : ''}
              {codes.commitments.length > MAX_INVITATIONS_PER_CALL
                ? `; a list this long is sent in ${Math.ceil(codes.commitments.length / MAX_INVITATIONS_PER_CALL)} transactions`
                : ''}
              .{listShort && invitedText.trim() === '' && ` The round needs at least ${floor} wallets, so at least ${floor} must be invited.`}
              {firstShort &&
                ` The first transaction carries ${firstCall} of them, fewer than the ${floor} wallets the round needs: lower that number, or open the round with fewer needed.`}
            </div>
          )}
          {codes.bad.length > 0 && (
            <div className="hint bad" data-testid="invitation-codes-bad">
              Not an invitation code:{' '}
              {codes.bad
                .slice(0, 5)
                .map((b) => `line ${b.line}, "${b.text}"`)
                .join('; ')}
              {codes.bad.length > 5 ? `; and ${codes.bad.length - 5} more` : ''}.
            </div>
          )}
        </label>

        <div>
          <span className="label">Claims open after the buy</span>
          <div className="seg" data-testid="claim-delay">
            {delays.map(([text, s]) => (
              <button key={s} type="button" className={claimDelay === s ? 'on' : ''} onClick={() => setClaimDelay(s)} data-testid={`claim-delay-${s}`}>
                {text}
              </button>
            ))}
          </div>
          <div className="hint">
            {claimDelay === 0
              ? 'Shares can be claimed as soon as the buy is made.'
              : `No share can be claimed for ${delays.find(([, s]) => s === claimDelay)![0].toLowerCase()} after the buy.`}{' '}
            With a wait, nobody who backed the round can sell in the first minutes after the opening, and every claim is at least that far in time from the buy, so no claim stands
            out by coming right after it. A round that fails pays back without any wait.
          </div>
        </div>

        <div>
          <span className="label">Shares are paid in</span>
          <div className="seg" data-testid="parts">
            {partChoices.map((n) => (
              <button key={n} type="button" className={parts === n ? 'on' : ''} onClick={() => setParts(n)} data-testid={`parts-${n}`}>
                {n === 1 ? 'One part' : `${n} parts`}
              </button>
            ))}
          </div>
          {parts > 1 && (
            <div className="row" style={{ marginTop: 8 }}>
              <span className="small muted">one every</span>
              <div className="seg" data-testid="part-interval">
                {intervals.map(([text, sec]) => (
                  <button key={sec} type="button" className={gap === sec ? 'on' : ''} onClick={() => setGap(sec)} data-testid={`part-interval-${sec}`}>
                    {text}
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className={scheduleOk ? 'hint' : 'hint bad'} data-testid="parts-hint">
            {parts === 1
              ? 'Every ticket claims its whole share at once.'
              : scheduleOk
                ? `Every ticket's share comes in ${parts} equal parts: the first when claims open, then one every ${intervals.find(([, sec]) => sec === gap)![0].toLowerCase()}, the last ${span((parts - 1) * gap)} after the first.`
                : 'The last part must come within a year of the first.'}{' '}
            With parts, those who backed the round cannot sell everything on the first day, and are not shut out until the end either. Each part is claimed with a proof of its own
            and can go to a different new address; nothing on the chain says that two parts came from one ticket.
          </div>
        </div>

        {runner && (
          <label className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
            <input
              type="checkbox"
              checked={useRunner}
              onChange={(e) => setUseRunner(e.target.checked)}
              data-testid="use-runner"
              style={{ flex: '0 0 auto', width: 'auto', marginTop: 4 }}
            />
            <span style={{ flex: 1, minWidth: 0 }}>
              Have the relayer make the buy
              <span className="hint" style={{ display: 'block' }}>
                For the first five minutes after the sale closes only the relayer ({short(runner.address)}) may make the buy; after that, anyone. Without this, anyone may make it
                at once, and a contract could wrap it in a buy and a sell of its own, up to the price limit.{' '}
                {runner.private
                  ? 'This relayer hands its buy straight to block builders, so it is first seen inside its block.'
                  : network.test
                    ? network.relayerUrl
                      ? 'On this test network the relayer is a separate service and sends its buy the ordinary way.'
                      : 'On this test network the relayer runs inside this page and sends its buy the ordinary way.'
                    : 'This relayer sends its buy the ordinary way, so it can still be seen before its block.'}
              </span>
            </span>
          </label>
        )}

        <div className="stack">
          <span className="label">Price limit: how far under the price now the buy may land</span>
          <div className="row">
            <div className="seg">
              {slips.map(([text, s]) => (
                <button
                  key={s}
                  type="button"
                  className={limitText === '' && slip === s ? 'on' : ''}
                  onClick={() => {
                    setSlip(s)
                    setLimitText('')
                  }}
                >
                  {text}
                </button>
              ))}
            </div>
          </div>
          <label className="field">
            <span>Each ticket must get at least{info ? `, in ${info.symbol}` : ''}</span>
            <input
              type="text"
              inputMode="decimal"
              value={limitText !== '' ? limitText : suggested ? tidy(formatUnits(suggested, decimals)) : ''}
              onChange={(e) => setLimitText(e.target.value)}
              placeholder={quote === undefined ? 'Pick a token first' : ''}
              className={limit ? '' : 'bad'}
              data-testid="limit"
            />
          </label>
          {quote === null && <div className="hint bad">OpenFour gives no price for a pot of this size. Type a limit yourself or change the ticket size.</div>}
          {quote && info && (
            <div className="hint">
              At OpenFour's price now, with all {max} tickets in the pot, one ticket gets about {amount(quote, decimals)} {info.symbol}. With fewer tickets it gets more.
            </div>
          )}
          {quote && info && limit !== null && limit > quote && (
            <div className="hint bad" data-testid="limit-over">
              This limit is above what a full round gets per ticket at the price now. Anyone could fill the round and make its buy fail, and every ticket would be paid back.
            </div>
          )}
          <div className="note">
            The limit is fixed when the round opens and nobody can change it. If the price runs away before the buy, the buy is not made and every ticket is paid back. That is what
            stops someone from pushing the price up just before the round buys.
          </div>
        </div>

        {session ? (
          <button type="button" className="btn primary big wide" onClick={() => void create()} disabled={!ready || busy} data-testid="create">
            <Busy busy={busy}>{busy ? 'Opening…' : 'Open the round'}</Busy>
          </button>
        ) : (
          <button type="button" className="btn primary big wide" onClick={() => setConnect(true)}>
            Connect a wallet to open a round
          </button>
        )}
        {connect && <WalletModal onClose={() => setConnect(false)} />}
      </div>

      <div className="stack-l">
        <div className="card stack">
          <h3>What you are setting</h3>
          <div className="kv">
            <div>
              <span>Smallest buy</span>
              <b className="num">
                {size && min >= 2 ? amount(size * BigInt(min), pay.decimals) : '—'} {pay.symbol}
              </b>
            </div>
            <div>
              <span>Largest buy</span>
              <b className="num">
                {size && countsOk ? amount(size * BigInt(max), pay.decimals) : '—'} {pay.symbol}
              </b>
            </div>
          </div>
          <p className="small muted">
            A large buy moves the price on a bonding curve. The price limit is per ticket and the suggestion is worked out for a full round, so the buy passes it at any number of
            tickets if the price does not move.
          </p>
        </div>
        <div className="card stack">
          <h3>Which tokens work</h3>
          <p className="small muted">
            Tokens created through OpenFour that are still on their bonding curve. Tickets are paid in what the token is priced in: {network.currency}, or the token's own quote
            asset. The contract asks OpenFour itself, so a token OpenFour does not know, or one that has moved on to a DEX, is refused.
          </p>
        </div>
      </div>
    </div>
  )
}
