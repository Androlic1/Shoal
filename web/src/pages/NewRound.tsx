import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { formatUnits, parseUnits, type Address, type WalletClient } from 'viem'
import * as actions from '../../../sdk/src/actions'
import { MAX_INVITATIONS_PER_CALL, MAX_INVITES_PER_CALL, MAX_RELEASE_TIME, MAX_TICKETS } from '../../../sdk/src/constants'
import { parseInvitationCodes } from '../../../sdk/src/keys'
import { estimateOpeningBuy } from '../../../sdk/src/launch'
import { estimateBuy, openingRuleBroken, OPENING_RULES, readOpenFourToken, readSealedLaunch, type OpenFourToken, type SealedLaunch } from '../../../sdk/src/openfour'
import { rosterInvitations, rosterListProblem } from '../../../sdk/src/rosters'
import { parseWallets, readToken, type TokenInfo } from '../../../sdk/src/round'
import { WalletModal } from '../components/Header'
import { Addr, Busy, useToast } from '../components/ui'
import { network } from '../config'
import { publicClient } from '../lib/chain'
import { amount, readAddress, reason, short, span, when } from '../lib/format'
import { useNow } from '../lib/hooks'
import { BUY_TIME, saleFits, type RoundTerms } from '../lib/launchFlow'
import { getRelayer } from '../lib/relayer'
import { readRosterNumber, rostersAt, useRoster, useRosters } from '../lib/rosters'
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

/// What a round is for. Each choice fills the terms that suit it and shows
/// only the fields it needs; every other term stays under Advanced.
export type Kind = 'open' | 'invited' | 'sealed'
const kinds: { kind: Kind; title: string; text: string }[] = [
  { kind: 'open', title: 'Open round', text: 'Anyone can take tickets.' },
  { kind: 'invited', title: 'Invited only', text: 'Only the wallets and private codes you list, with a cap per wallet.' },
  { kind: 'sealed', title: 'Sealed launch', text: 'A new token that nobody can buy before your round does.' },
]
/// The terms a sealed launch's round starts from: ones that meet the rules for an opening round.
const OPENING_CAP = 3
const openingDefaults = {
  cap: String(OPENING_CAP),
  wallets: String(OPENING_RULES.minWallets),
  min: String(OPENING_CAP * OPENING_RULES.shareDivisor),
  parts: OPENING_RULES.minParts,
  gap: 3600,
}

export function NewRound() {
  const toast = useToast()
  const [kind, setKind] = useState<Kind>('open')
  return (
    <div className="narrow stack-l">
      <div>
        <h2>Open a round</h2>
        <p className="muted">Opening a round gives you no say over it afterwards and no cut of it.</p>
      </div>
      <div className="presets" role="tablist" aria-label="What the round is for" data-testid="presets">
        {kinds.map((k) => (
          <button
            key={k.kind}
            type="button"
            role="tab"
            aria-selected={kind === k.kind}
            className={kind === k.kind ? 'preset on' : 'preset'}
            onClick={() => setKind(k.kind)}
            data-testid={`preset-${k.kind}`}
          >
            <b>{k.title}</b>
            <span>{k.text}</span>
          </button>
        ))}
      </div>
      {kind === 'sealed' ? (
        <div className="card stack" data-testid="sealed-intro">
          <h3>A sealed launch is one form and one button</h3>
          <p className="muted">You name the token and read the round's terms, then press Launch once. Your wallet asks you to confirm three transactions, one after the other:</p>
          <ol className="plain-steps">
            <li>The token is created on OpenFour with the sealed-opening module.</li>
            <li>Its round is opened. It must need at least {OPENING_RULES.minWallets} wallets, with no wallet holding more than a tenth.</li>
            <li>That round is named as the opening round. Until it buys, OpenFour refuses every other buy.</li>
          </ol>
          <div>
            <a className="btn primary" href="#/launch" data-testid="sealed-guide">
              Start a sealed launch
            </a>
          </div>
        </div>
      ) : (
        <RoundForm
          kind={kind}
          onOpened={(id, hash) => {
            toast({ kind: 'good', text: `Round ${id} is open.`, hash })
            window.location.hash = `#/round/${id}`
          }}
        />
      )}
    </div>
  )
}

/// The tokens the form offers, each once. Where two carry the same symbol, their addresses tell them apart.
const knownTokens = (() => {
  const seen = new Set<string>()
  const once = network.tokens.filter((t) => {
    const key = t.address.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  // A note starts with the token's symbol where it has one: "REEF, a test token on OpenFour".
  const named = once.map((t) => {
    const m = /^([A-Za-z0-9]{1,10}),\s*(.+)$/.exec(t.note)
    return { address: t.address, symbol: m ? m[1]! : null, text: m ? m[2]! : t.note }
  })
  const label = (t: (typeof named)[number]) => (t.symbol ?? t.text).toLowerCase()
  return named.map((t) => ({ ...t, shared: named.filter((o) => label(o) === label(t)).length > 1 }))
})()

/// The terms of a new round: what is chosen, whether it can be opened, and
/// the fields that choose it. `launch` is given by the sealed-launch guide:
/// the token is then fixed, and the round is the one the launch will open
/// with. `draft` is given where the token does not exist yet: the terms of
/// its opening round are chosen and checked ahead of it, against a seal of
/// `sealedFor` seconds, and what needs the token (OpenFour's price, and the
/// price limit taken from it) is left for when it is there. A sealed launch
/// can be bound to a roster: ahead of the token the roster is chosen here,
/// and for a token that exists the chain says which it is, for good.
export function useRoundTerms({ kind, launch, draft }: { kind: Kind; launch?: { token: Address; sealed: SealedLaunch }; draft?: { sealedFor: number } }) {
  const { session } = useWallet()
  const now = useNow()
  const ahead = draft !== undefined
  const [tokenText, setTokenText] = useState<string>(launch?.token ?? knownTokens[0]?.address ?? '')
  /// Whether the address is typed rather than picked from the tokens offered.
  const [otherToken, setOtherToken] = useState(knownTokens.length === 0)
  const [of, setOf] = useState<OpenFourToken | null>(null)
  const [info, setInfo] = useState<TokenInfo | null>(null)
  /// What tickets are paid in: the native coin, or the token's quote asset.
  const [pay, setPay] = useState<{ symbol: string; decimals: number }>({ symbol: network.currency, decimals: 18 })
  const opening = kind === 'sealed'
  /// The roster a token that exists is bound to; zero for none.
  const boundRoster = launch?.sealed.roster ?? 0n
  /// A sealed launch's round is open to any wallet unless its opener chooses a list, or binds the launch to a roster.
  const [who, setWho] = useState<'any' | 'listed' | 'roster'>(boundRoster !== 0n ? 'roster' : 'any')
  const byList = who === 'listed' && boundRoster === 0n
  const byRoster = opening && (who === 'roster' || boundRoster !== 0n)
  /// A roster can be chosen where the network has rosters and the token is yet to be created.
  const rosterOffered = opening && rostersAt !== null && ahead
  const [rosterText, setRosterText] = useState(boundRoster !== 0n ? boundRoster.toString() : '')
  const rosterId = byRoster ? (boundRoster !== 0n ? boundRoster : readRosterNumber(rosterText)) : null
  const { roster } = useRoster(rosterId, launch?.sealed.rosters ?? rostersAt)
  const { rosters: known } = useRosters(byRoster && boundRoster === 0n)
  const listed = kind === 'invited' || (opening && byList)
  /// The cap and the floor are part of the form, not of Advanced.
  const capped = kind !== 'open'
  const [perWallet, setPerWallet] = useState(opening ? openingDefaults.cap : capped ? '3' : '')
  const [walletsText, setWalletsText] = useState(opening ? openingDefaults.wallets : capped ? '2' : '')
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
  const [minTickets, setMinTickets] = useState(opening ? openingDefaults.min : '3')
  const [maxTickets, setMaxTickets] = useState('100')
  const [commit, setCommit] = useState(900)
  const [slip, setSlip] = useState(10)
  const [quote, setQuote] = useState<bigint | null | undefined>(undefined)
  const [limitText, setLimitText] = useState('')
  const [claimDelay, setClaimDelay] = useState(kind === 'sealed' ? 3600 : 0)
  const [invitedText, setInvitedText] = useState('')
  const invited = useMemo(() => parseWallets(invitedText), [invitedText])
  const [codesText, setCodesText] = useState('')
  const codes = useMemo(() => parseInvitationCodes(codesText), [codesText])
  const [parts, setParts] = useState(opening ? openingDefaults.parts : 1)
  const [gap, setGap] = useState(opening ? openingDefaults.gap : 86400)
  const [advanced, setAdvanced] = useState(false)

  // Each choice starts from its own terms; a round for everyone has no list, cap or floor left over from another choice.
  useEffect(() => {
    if (opening) return
    setPerWallet(capped ? '3' : '')
    setWalletsText(capped ? '2' : '')
  }, [capped, opening])
  useEffect(() => {
    if (!listed) {
      setInvitedText('')
      setCodesText('')
    }
  }, [listed])

  const typedToken = readAddress(tokenText)
  const token: Address | null = ahead ? null : typedToken.address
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
  const listedCount = invited.wallets.length + codes.commitments.length
  const listShort = listedCount > 0 && Number.isFinite(floor) && floor > listedCount
  // The first transaction must already invite as many as the round needs wallets.
  const firstCall = Math.min(invited.wallets.length, MAX_INVITES_PER_CALL) + Math.min(codes.commitments.length, MAX_INVITATIONS_PER_CALL)
  const firstShort = !listShort && listedCount > 0 && Number.isFinite(floor) && floor > firstCall
  const listMissing = listed && listedCount === 0
  const invitedOk = invited.bad.length === 0 && codes.bad.length === 0 && !listShort && !firstShort && !listMissing && codes.commitments.length <= MAX_TICKETS
  const scheduleOk = parts === 1 || (parts - 1) * gap <= MAX_RELEASE_TIME
  // In an opening round the fewest tickets follow the cap: ten wallets at the cap must not hold more than them.
  useEffect(() => {
    if (!opening || !(cap >= 1) || cap > MAX_TICKETS / OPENING_RULES.shareDivisor) return
    const least = cap * OPENING_RULES.shareDivisor
    setMinTickets((m) => (/^\d+$/.test(m) && Number(m) >= least ? m : String(least)))
    setMaxTickets((m) => (/^\d+$/.test(m) && Number(m) >= least ? m : String(least)))
  }, [opening, cap])
  // What the token's module would refuse when the round is named, said before the round is opened.
  const ruleBroken =
    opening && Number.isFinite(min) && Number.isFinite(cap) && Number.isFinite(floor)
      ? openingRuleBroken({ minTickets: min, maxPerWallet: cap, minWallets: floor, claimDelay, parts, partInterval: parts > 1 ? gap : 0 })
      : null

  // What OpenFour says about the token, and whether it is still sealed for an opening round.
  const [sealedToken, setSealedToken] = useState<SealedLaunch | null>(launch?.sealed ?? null)
  useEffect(() => {
    setOf(null)
    setInfo(null)
    setSealedToken(launch?.sealed ?? null)
    if (!token) return
    let live = true
    setChecking(true)
    if (!launch) void readSealedLaunch(publicClient, network.registry, token, network.shoal).then((s) => live && setSealedToken(s))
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token])
  const stillSealed = sealedToken !== null && !sealedToken.opened && now < Number(sealedToken.sealedUntil)
  // A sealed token opens by itself when its time runs out, so its round has to close and buy before that.
  const sealedLeft = draft ? draft.sealedFor : stillSealed ? Number(sealedToken.sealedUntil) - now : Infinity
  const fits = (seconds: number) => saleFits(seconds, sealedLeft)
  const commitOk = fits(commit)

  // OpenFour's price for one ticket when every ticket is taken. A larger pot
  // gets fewer tokens per ticket, so a limit under this figure holds at any
  // size the round can reach; one taken from the smallest pot would let
  // anyone make the round fail by filling it. A sealed token gives no price
  // to anyone, so its opening price is asked as if the seal were over.
  const sealedModule = sealedToken?.module
  const sealedOpener = sealedToken?.opener
  useEffect(() => {
    setQuote(undefined)
    if (!token || !of?.tradable || !size || !countsOk) return
    let live = true
    const budget = size * BigInt(max)
    void estimateBuy(publicClient, network.registry, token, budget, network.shoal)
      .then((q) =>
        q === null && sealedModule && sealedOpener
          ? estimateOpeningBuy(publicClient, network.registry, token, { module: sealedModule, opener: sealedOpener }, budget, network.shoal)
          : q,
      )
      .then((q) => live && setQuote(q === null ? null : q / BigInt(max)))
    return () => {
      live = false
    }
  }, [token, of?.tradable, size, max, countsOk, sealedModule, sealedOpener])

  // The limit follows the quote until the owner types one.
  const suggested = quote ? (quote * BigInt(100 - slip)) / 100n : null
  const decimals = info?.decimals ?? 18
  const limitTyped = limitText.trim() !== ''
  const limit = useMemo(() => {
    if (limitText.trim() === '') return suggested
    try {
      const v = parseUnits(limitText.trim(), decimals)
      return v > 0n ? v : null
    } catch {
      return null
    }
  }, [limitText, suggested, decimals])

  // What keeps the chosen roster from serving this round, in words; null when nothing does, and when no roster is chosen.
  const keepsRoster = ahead && !!roster && !!session && roster.keeper.toLowerCase() === session.address.toLowerCase()
  const rosterProblem: string | null = !byRoster
    ? null
    : rosterId === null
      ? rosterText.trim() === ''
        ? 'Enter the number of the roster.'
        : 'A roster is named by its number.'
      : roster === undefined
        ? 'Reading the roster…'
        : roster === null
          ? `There is no roster ${rosterId}.`
          : keepsRoster
            ? 'You keep this roster. A launch can be bound only to a roster kept by another address.'
            : Number.isFinite(floor)
              ? rosterListProblem(roster.size, floor, { maxPerWallet: cap, maxTickets: max, sale: commit })
              : null
  const notOpener = launch !== undefined && session !== null && session.address.toLowerCase() !== launch.sealed.opener.toLowerCase()
  // What keeps the terms themselves from making a round, whatever the token; null when nothing does.
  const termsProblem: string | null = !size
    ? 'Enter a ticket size above zero.'
    : !commitOk
      ? 'The sale must close, and the buy be made, before the token stops being sealed. Pick a shorter sale.'
      : !countsOk
        ? 'Check the fewest and the most tickets, under Advanced.'
        : !capOk
          ? 'The limit per wallet must be a number.'
          : !floorOk
            ? 'The fewest wallets need a limit per wallet small enough that fewer wallets cannot take every ticket.'
            : ruleBroken
              ? ruleBroken
              : rosterProblem
                ? rosterProblem
                : listMissing
                  ? floor > 1
                    ? `List the invited wallets or private codes: at least ${floor}, the fewest wallets the round needs.`
                    : 'List at least one invited wallet or private code.'
                  : !invitedOk
                    ? 'Check the invited wallets and codes.'
                    : !scheduleOk
                      ? 'The last part must come within a year of the first.'
                      : null
  // The first thing that keeps the round from being opened, in words; null when it can be. Ahead of the token,
  // only the terms are checked: the token and OpenFour's price for it come once it is created.
  const problem: string | null = ahead
    ? (termsProblem ?? (limitTyped && !limit ? 'The price limit must be a number above zero, under Advanced.' : null))
    : !token
      ? otherToken || knownTokens.length === 0
        ? 'Enter the token address.'
        : 'Pick a token.'
      : !of
        ? 'Asking OpenFour about the token…'
        : !of.tradable
          ? (of.reason ?? 'This token is not trading on OpenFour.')
          : (termsProblem ??
            (quote === undefined && !limitTyped
              ? "Asking OpenFour's price…"
              : !limit
                ? 'Set the price limit, under Advanced.'
                : notOpener
                  ? 'Only the wallet that created the token can open its opening round.'
                  : null))
  const ready = problem === null

  /// The terms as they stand, for a round that is opened once its token exists; null while they cannot make a round.
  const chosen: RoundTerms | null = useMemo(
    () =>
      size && Number.isFinite(min) && Number.isFinite(max) && Number.isFinite(cap) && Number.isFinite(floor)
        ? {
            size: size.toString(),
            minTickets: min,
            maxTickets: max,
            sale: commit,
            maxPerWallet: cap,
            minWallets: floor,
            claimDelay,
            parts,
            partInterval: parts > 1 ? gap : 0,
            slip,
            limitText: limitText.trim(),
            // A round for a roster's members has no list of its own: the roster's codes are read when it is opened.
            invited: byRoster ? [] : invited.wallets,
            invitations: byRoster ? [] : codes.commitments.map((c) => c.toString()),
            ...(useRunner && runner ? { runner: runner.address } : {}),
            ...(byRoster && rosterId !== null ? { roster: Number(rosterId) } : {}),
          }
        : null,
    [size, min, max, cap, floor, commit, claimDelay, parts, gap, slip, limitText, invited.wallets, codes.commitments, useRunner, runner, byRoster, rosterId],
  )
  /// How long the round's lists are, for counting the transactions that carry them: a roster's codes are sent like any other private invitations.
  const listSize = { invited: byRoster ? 0 : invited.wallets.length, codes: byRoster ? (roster?.size ?? 0) : codes.commitments.length }

  /// Opens the round with the terms as they stand.
  const open = async (wallet: WalletClient): Promise<{ id: bigint; hash: string }> => {
    if (!ready || !token || !size || !limit) throw new Error(problem ?? 'The round cannot be opened yet.')
    // For a token bound to a roster the list is the roster's own, read now: every code, in the roster's order.
    const fromRoster = byRoster && rosterId !== null && launch?.sealed.rosters ? await rosterInvitations(publicClient, launch.sealed.rosters, rosterId, floor) : null
    const commitEnd = (await publicClient.getBlock()).timestamp + BigInt(commit)
    return actions.createRound(
      { publicClient, wallet, shoal: network.shoal },
      {
        token,
        ticketSize: size,
        minTokensPerTicket: limit,
        minTickets: min,
        maxTickets: max,
        commitEnd,
        executeEnd: commitEnd + BigInt(BUY_TIME),
        maxPerWallet: cap,
        minWallets: floor,
        ...(useRunner && runner ? { runner: runner.address } : {}),
        claimDelay,
        parts,
        partInterval: parts > 1 ? gap : 0,
        invited: fromRoster ? [] : invited.wallets,
        invitations: fromRoster ? fromRoster.invitations : codes.commitments,
      },
    )
  }

  const picked = token && !otherToken ? knownTokens.find((t) => t.address.toLowerCase() === token.toLowerCase()) : undefined
  const addressField = (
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
    </label>
  )
  const tokenField = (
    <div className="stack" data-testid="token-choice">
      {knownTokens.length > 0 && (
        <div>
          <span className="label">Token</span>
          <div className="tokens" role="group" aria-label="Token">
            {knownTokens.map((t) => (
              <button
                key={t.address}
                type="button"
                className={picked?.address === t.address ? 'tok on' : 'tok'}
                aria-pressed={picked?.address === t.address}
                onClick={() => {
                  setOtherToken(false)
                  setTokenText(t.address)
                }}
                title={t.address}
                data-testid="token-suggestion"
              >
                {t.symbol && <b>{t.symbol}</b>}
                {t.shared && <code>{short(t.address)}</code>}
                <span>{t.text}</span>
              </button>
            ))}
            <button
              type="button"
              className={otherToken ? 'tok on' : 'tok'}
              aria-pressed={otherToken}
              onClick={() => {
                if (!otherToken) setTokenText('')
                setOtherToken(true)
              }}
              data-testid="token-other"
            >
              <b>Another token</b>
              <span>Enter its address</span>
            </button>
          </div>
        </div>
      )}
      {otherToken && addressField}
      <div>
        {token && checking && <div className="hint">Asking OpenFour…</div>}
        {token && of && !checking && (
          <div className={`hint ${of.tradable ? 'good' : 'bad'}`} data-testid="token-status">
            {of.tradable ? `${of.symbol} (${of.name}) is trading on OpenFour, priced in ${pay.symbol}.` : of.reason}
            {of.tradable && of.antiSniper && ' It has an anti-sniper fee in its first blocks.'}
          </div>
        )}
        {token && stillSealed && (
          <div className="note" style={{ marginTop: 8 }} data-testid="token-sealed">
            This token is sealed until its opening round buys. <a href={`#/launch/${token}`}>The sealed-launch page</a> opens that round and names it.
          </div>
        )}
      </div>
    </div>
  )

  const sizeField = (
    <label className="field">
      <span>Ticket size, in {pay.symbol}</span>
      <input type="text" inputMode="decimal" value={sizeText} onChange={(e) => setSizeText(e.target.value)} className={size ? '' : 'bad'} data-testid="size" />
      <div className="hint">Every ticket costs exactly this.</div>
    </label>
  )

  const saleField = (
    <div>
      <span className="label">Tickets are sold for</span>
      <div className="seg" data-testid="sale">
        {windows.map(([text, s]) => (
          <button key={s} type="button" className={commit === s ? 'on' : ''} onClick={() => setCommit(s)} disabled={!fits(s)}>
            {text}
          </button>
        ))}
      </div>
      <div className="hint">
        Then anyone has one hour to make the buy.
        {draft
          ? ` The token stays sealed for ${span(draft.sealedFor)} at most, so the buy must come before then.`
          : stillSealed && ` The token stays sealed until ${when(sealedToken.sealedUntil)}, so the buy must come before then.`}
      </div>
    </div>
  )

  const countFields = (
    <>
      <label className="field">
        <span>Fewest tickets for the buy</span>
        <input type="text" inputMode="numeric" value={minTickets} onChange={(e) => setMinTickets(e.target.value)} className={min >= 2 ? '' : 'bad'} data-testid="min" />
        <div className="hint">At least 2. Below this the round pays everyone back.</div>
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
        <div className="hint">Caps the size of the one buy. Up to {MAX_TICKETS.toLocaleString('en-US')}.</div>
      </label>
    </>
  )

  const walletFields = (
    <>
      <label className="field">
        <span>Most tickets per wallet{capped ? '' : ' (optional)'}</span>
        <input
          type="text"
          inputMode="numeric"
          value={perWallet}
          onChange={(e) => setPerWallet(e.target.value)}
          placeholder="no limit"
          className={capOk ? '' : 'bad'}
          data-testid="per-wallet"
        />
        <div className="hint">Keeps one wallet from taking most of the round. It counts wallets, not people.</div>
      </label>
      <label className="field">
        <span>Fewest wallets{capped ? '' : ' (optional)'}</span>
        <input
          type="text"
          inputMode="numeric"
          value={walletsText}
          onChange={(e) => setWalletsText(e.target.value)}
          placeholder="no rule"
          className={floorOk ? '' : 'bad'}
          data-testid="min-wallets"
        />
        <div className="hint">With fewer different wallets the round does not buy, and pays everyone back.</div>
        {floor >= 2 && !floorOk && (
          <div className="hint bad" data-testid="floor-needs-cap">
            This needs a limit per wallet small enough that {floor - 1} wallet{floor === 2 ? '' : 's'} cannot take all {Number.isFinite(max) ? max : ''} tickets.
          </div>
        )}
      </label>
    </>
  )

  const listFields = (
    <>
      <label className="field">
        <span>Invited wallets{kind === 'open' ? ' (optional)' : ''}</span>
        <textarea
          rows={3}
          value={invitedText}
          onChange={(e) => setInvitedText(e.target.value)}
          placeholder="One address per line, or separated by commas."
          spellCheck={false}
          className={invited.bad.length > 0 ? 'mono bad' : 'mono'}
          data-testid="invited"
        />
        <div className="hint">Only listed wallets can buy. This list is public for good; you can add to it while tickets are sold, and never remove.</div>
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
        <span>Private invitations{kind === 'open' ? ' (optional)' : ''}</span>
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
          Codes that name no wallet. Each invited person makes one under <a href="#/invite">Invitations</a> and sends it to you; you still know whom each code came from.
        </div>
        {codesText.trim() !== '' && (
          <div className={codes.bad.length > 0 || listShort || firstShort ? 'hint bad' : 'hint'} data-testid="invitation-codes-count">
            {codes.commitments.length} private invitation{codes.commitments.length === 1 ? '' : 's'}
            {codes.repeats > 0 ? `; ${codes.repeats} repeated ${codes.repeats === 1 ? 'entry' : 'entries'} left out` : ''}
            {codes.commitments.length > MAX_INVITATIONS_PER_CALL
              ? `; a list this long is sent in ${Math.ceil(codes.commitments.length / MAX_INVITATIONS_PER_CALL)} transactions`
              : ''}
            .{listShort && invitedText.trim() === '' && ` The round needs at least ${floor} wallets, so at least ${floor} must be invited.`}
            {firstShort && ` The first transaction carries ${firstCall} of them, fewer than the ${floor} wallets the round needs: lower that number.`}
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
    </>
  )

  const claimFields = (
    <>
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
            : `No share can be claimed for ${delays.find(([, s]) => s === claimDelay)![0].toLowerCase()} after the buy, so nobody sells in the first minutes.`}{' '}
          A round that fails pays back at once.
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
              ? `Every ticket's share comes in ${parts} equal parts: the first when claims open, then one every ${intervals.find(([, sec]) => sec === gap)![0].toLowerCase()}, the last ${span((parts - 1) * gap)} after the first. Each part can go to a new address of its own.`
              : 'The last part must come within a year of the first.'}
        </div>
      </div>
    </>
  )

  const runnerField = runner && (
    <label className="opt" style={{ marginTop: 0 }}>
      <input type="checkbox" checked={useRunner} onChange={(e) => setUseRunner(e.target.checked)} data-testid="use-runner" />
      <span>
        Have the relayer make the buy
        <span className="hint" style={{ display: 'block', marginTop: 2 }}>
          For five minutes after the sale closes only the relayer ({short(runner.address)}) may make the buy, so that nobody can wrap it in a trade of their own.{' '}
          {runner.private ? 'It hands the buy straight to block builders.' : 'It sends the buy the ordinary way, so the buy can still be seen before its block.'}
        </span>
      </span>
    </label>
  )

  const limitField = (
    <div className="stack">
      <span className="label">Price limit: how far under the price now the buy may land</span>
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
      <label className="field">
        <span>Each ticket must get at least{info ? `, in ${info.symbol}` : ''}</span>
        <input
          type="text"
          inputMode="decimal"
          value={limitText !== '' ? limitText : suggested ? tidy(formatUnits(suggested, decimals)) : ''}
          onChange={(e) => setLimitText(e.target.value)}
          placeholder={ahead ? "Taken from OpenFour's price" : quote === undefined ? 'Pick a token first' : ''}
          className={limit || (ahead && !limitTyped) ? '' : 'bad'}
          data-testid="limit"
        />
        {ahead && (
          <div className="hint" data-testid="limit-later">
            {limitTyped
              ? 'The round is opened with this limit, counted in the new token.'
              : `Left empty, the limit is set when the token is created: ${slip}% under OpenFour's price for one ticket of a full round.`}
          </div>
        )}
      </label>
      {quote === null && <div className="hint bad">OpenFour gives no price for a pot of this size. Type a limit yourself or change the ticket size.</div>}
      {quote && info && (
        <div className="hint">
          With all {max} tickets in the pot, one ticket gets about {amount(quote, decimals)} {info.symbol} at the price now; with fewer tickets, more.
        </div>
      )}
      {quote && info && limit !== null && limit > quote && (
        <div className="hint bad" data-testid="limit-over">
          This limit is above what a full round gets per ticket now. Anyone could fill the round and make its buy fail, and every ticket would be paid back.
        </div>
      )}
    </div>
  )

  const whoText = byRoster
    ? roster
      ? `The ${roster.size} member${roster.size === 1 ? '' : 's'} of roster ${roster.id}`
      : 'The members of a roster'
    : listedCount === 0
      ? 'Any wallet'
      : [
          invited.wallets.length > 0 && `${invited.wallets.length} wallet${invited.wallets.length === 1 ? '' : 's'}`,
          codes.commitments.length > 0 && `${codes.commitments.length} private code${codes.commitments.length === 1 ? '' : 's'}`,
        ]
          .filter(Boolean)
          .join(' and ')
  const summary: [string, ReactNode][] = [
    ['Who can take tickets', `${whoText}${cap > 0 ? `, up to ${cap} each` : ''}${floor > 0 ? `; at least ${floor} wallets` : ''}`],
    ['The one buy', size && countsOk ? `${amount(size * BigInt(min), pay.decimals)} to ${amount(size * BigInt(max), pay.decimals)} ${pay.symbol} (${min} to ${max} tickets)` : '—'],
    ['Price limit', limit && info ? `at least ${amount(limit, decimals)} ${info.symbol} per ticket` : '—'],
    ['Claims', `${claimDelay === 0 ? 'right after the buy' : `${span(claimDelay)} after the buy`}${parts > 1 ? `, in ${parts} parts` : ''}`],
  ]

  const fields = (
    <>
      {!launch && !ahead && tokenField}
      {sizeField}
      {saleField}
      {opening && (
        <div className="note" data-testid="opening-rules">
          <b>Rules for an opening round.</b> It needs at least {OPENING_RULES.minWallets} different wallets, no wallet may take more than a tenth of its tickets, and shares are
          paid in two or more parts over at least an hour. Its buy must be made before the token stops being sealed.{' '}
          {launch && !launch.sealed.rules
            ? 'This token was created before its module enforced them; this page holds the round to them all the same.'
            : 'The token refuses to name a round that does not meet them.'}
        </div>
      )}
      {capped && <div className="grid-form">{walletFields}</div>}
      {opening && (
        <div className="stack">
          <div>
            <span className="label">Who can take tickets</span>
            {boundRoster !== 0n ? (
              <div className="seg" data-testid="who">
                <button type="button" className="on" disabled data-testid="who-roster">
                  Members of a roster
                </button>
              </div>
            ) : (
              <div className="seg" data-testid="who">
                <button type="button" className={who === 'any' ? 'on' : ''} onClick={() => setWho('any')} data-testid="who-any">
                  Any wallet
                </button>
                <button type="button" className={who === 'listed' ? 'on' : ''} onClick={() => setWho('listed')} data-testid="who-listed">
                  Only wallets I invite
                </button>
                {rosterOffered && (
                  <button type="button" className={who === 'roster' ? 'on' : ''} onClick={() => setWho('roster')} data-testid="who-roster">
                    Members of a roster
                  </button>
                )}
              </div>
            )}
            <div className="hint">
              {boundRoster !== 0n
                ? `This token was bound to roster ${boundRoster} when it was created. That cannot be changed.`
                : byRoster
                  ? 'The token is bound for good to a roster kept by another address. Its members alone can take tickets.'
                  : byList
                    ? `Required: list at least ${Number.isFinite(floor) && floor > 0 ? floor : OPENING_RULES.minWallets} wallets or private codes below. Nobody else can take a ticket.`
                    : 'Any wallet can take tickets, up to the limit per wallet.'}
            </div>
          </div>
          {byRoster && (
            <div className="stack">
              {boundRoster === 0n && (
                <label className="field">
                  <span>Roster number</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={rosterText}
                    onChange={(e) => setRosterText(e.target.value)}
                    placeholder="1"
                    className={rosterText.trim() !== '' && (rosterId === null || roster === null) ? 'bad' : ''}
                    data-testid="roster-id"
                  />
                </label>
              )}
              {boundRoster === 0n && known && known.length > 0 && (
                <div className="row" data-testid="roster-pick">
                  {known.slice(0, 8).map((r) => (
                    <button
                      key={r.id.toString()}
                      type="button"
                      className={rosterId === r.id ? 'btn small primary' : 'btn small'}
                      aria-pressed={rosterId === r.id}
                      onClick={() => setRosterText(r.id.toString())}
                      title={`Roster ${r.id}, kept by ${r.keeper}`}
                      data-testid={`roster-pick-${r.id}`}
                    >
                      {r.id.toString()} · {r.name} · {short(r.keeper)} · {r.size} member{r.size === 1 ? '' : 's'}
                    </button>
                  ))}
                </div>
              )}
              {roster && (
                <div className={rosterProblem ? 'hint bad' : 'hint'} data-testid="roster-line">
                  Roster {roster.id.toString()}, {roster.name}, kept by <Addr address={roster.keeper} />, has {roster.size} member{roster.size === 1 ? '' : 's'}. Only they can take
                  tickets, each from one wallet; you cannot add anyone. <a href={`#/roster/${roster.id}`}>See the roster</a>
                </div>
              )}
              {rosterId !== null && roster !== undefined && rosterProblem && (
                <div className="hint bad" data-testid="roster-problem">
                  {rosterProblem}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {listed && listFields}
      {opening && claimFields}

      <details className="more" open={advanced} onToggle={(e) => setAdvanced(e.currentTarget.open)}>
        <summary data-testid="advanced">Advanced</summary>
        <div className="stack-l" style={{ marginTop: 16 }}>
          <div className="grid-form">
            {countFields}
            {!capped && walletFields}
          </div>
          {kind === 'open' && listFields}
          {!opening && claimFields}
          {runnerField}
          {limitField}
        </div>
      </details>
    </>
  )

  return { fields, summary, problem, ready, chosen, open, listSize }
}

/// The form that opens a round. In the sealed-launch guide the same press goes
/// on to name the round: `onOpened` is waited for, and the button stays busy
/// until it is done.
export function RoundForm({
  kind,
  launch,
  submit = 'Open the round',
  onOpened,
}: {
  kind: Kind
  launch?: { token: Address; sealed: SealedLaunch }
  submit?: string
  onOpened: (id: bigint, hash: string) => void | Promise<void>
}) {
  const { session } = useWallet()
  const toast = useToast()
  const [connect, setConnect] = useState(false)
  const [busy, setBusy] = useState(false)
  const { fields, summary, problem, ready, open } = useRoundTerms({ kind, launch })

  const create = async () => {
    if (!session || !ready) return
    setBusy(true)
    try {
      const { id, hash } = await open(session.wallet)
      await onOpened(id, hash)
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card stack-l" data-testid="round-form">
      {fields}

      <div className="stack">
        <div className="kv terms" data-testid="summary">
          {summary.map(([name, value]) => (
            <div key={name}>
              <span>{name}</span>
              <b>{value}</b>
            </div>
          ))}
        </div>
        <div className="note">
          <b>These terms are fixed once the round opens.</b> If OpenFour cannot give the price limit per ticket, the buy is not made and every ticket is paid back.
        </div>
        {session ? (
          <button type="button" className="btn primary big wide" onClick={() => void create()} disabled={!ready || busy} data-testid="create">
            <Busy busy={busy}>{busy ? 'Opening…' : submit}</Busy>
          </button>
        ) : (
          <button type="button" className="btn primary big wide" onClick={() => setConnect(true)}>
            Connect a wallet to open a round
          </button>
        )}
        {session && problem && (
          <div className="hint" data-testid="create-why">
            {problem}
          </div>
        )}
      </div>
      {connect && <WalletModal onClose={() => setConnect(false)} />}
    </div>
  )
}
