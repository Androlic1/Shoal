import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { Address, Hex } from 'viem'
import { MAX_INVITATIONS_PER_CALL, MAX_INVITES_PER_CALL } from '../../../sdk/src/constants'
import { OPENING_RULES } from '../../../sdk/src/openfour'
import {
  createToken as createOnOpenFour,
  isLaunchAskedFor,
  readCreationTerms,
  readLaunch,
  sealedLaunchOf,
  sendCreation,
  type CreationTerms,
  type LaunchState,
} from '../../../sdk/src/launch'
import { readToken, type TokenInfo } from '../../../sdk/src/round'
import { WalletModal } from '../components/Header'
import { Addr, Busy, FullAddress, Tx, useToast } from '../components/ui'
import { network } from '../config'
import { publicClient } from '../lib/chain'
import { duration, readAddress, reason, short, when } from '../lib/format'
import { useNow } from '../lib/hooks'
import { addStarted, dropTerms, loadSent, loadStarted, loadTerms, nameChosenRound, openChosenRound, saveSent, saveTerms, termsInWords } from '../lib/launch'
import { confirmations, runLaunch, STEPS, stepsLeft, type Progress, type RoundTerms, type Sent, type StepName } from '../lib/launchFlow'
import { getRelayer } from '../lib/relayer'
import { rostersAt, useRoster } from '../lib/rosters'
import { useWallet, type Session } from '../lib/wallet'
import { RoundForm, useRoundTerms } from './NewRound'

const sealedTimes: [string, number][] = [
  ['1 day', 86400],
  ['3 days', 259200],
  ['7 days', 604800],
  ['14 days', 1209600],
]

const titles: Record<StepName, string> = { create: 'Create the token', round: 'Open its round', name: 'Name it as the opening round' }
const inWords = (n: number) => ['no', 'one', 'two', 'three', 'four', 'five', 'six'][n] ?? String(n)
const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${inWords(n)} times`)
/// What a step that is being sent waits for. A demo wallet's key is in the page, so nothing asks.
const asking = (session: Session | null) => (session?.kind === 'demo' ? 'Sending…' : 'Confirm in your wallet')

type StepState = 'done' | 'now' | 'wait'
function Step({ n, title, state, tx, note, children }: { n: number; title: string; state: StepState; tx?: string; note?: string; children?: ReactNode }) {
  return (
    <section className={`card gstep ${state}`} data-testid={`launch-step-${n}`} data-state={state}>
      <div className="gstep-head">
        <span className="gstep-mark" aria-hidden="true">
          {state === 'done' ? '✓' : n}
        </span>
        <h3>{title}</h3>
        {state === 'done' && <span className="sr-only">Done</span>}
        {note && (
          <span className="small muted" data-testid={`launch-note-${n}`}>
            {note}
          </span>
        )}
        {tx && (
          <span data-testid={`launch-tx-${n}`}>
            <Tx hash={tx} label="Transaction" />
          </span>
        )}
      </div>
      {children && <div className="stack">{children}</div>}
    </section>
  )
}

/// The three transactions of a launch on three lines: which is waiting, which is asked for now, which is sent.
type Line = 'wait' | 'now' | 'done' | 'failed'
function Checklist({ lines, sent, session }: { lines: Record<StepName, Line>; sent: Sent; session: Session | null }) {
  return (
    <ol className="checklist" data-testid="launch-progress">
      {STEPS.map((step, i) => {
        const state = lines[step]
        return (
          <li key={step} className={state} data-testid={`launch-step-${i + 1}`} data-state={state}>
            <span className="gstep-mark" aria-hidden="true">
              {state === 'done' ? '✓' : i + 1}
            </span>
            <span className="grow">{titles[step]}</span>
            {state !== 'wait' && (
              <span className={state === 'failed' ? 'small bad-text' : 'small muted'} data-testid={`launch-note-${i + 1}`}>
                {state === 'now' ? asking(session) : state === 'done' ? 'Sent' : 'Not sent'}
              </span>
            )}
            {sent[step] && (
              <span data-testid={`launch-tx-${i + 1}`}>
                <Tx hash={sent[step]} label="Transaction" />
              </span>
            )}
          </li>
        )
      })}
    </ol>
  )
}

/// The chosen terms of the opening round, in sentences. `members` is how many members their roster has, if they name one.
function TermsInWords({ terms, members }: { terms: RoundTerms; members?: number }) {
  return (
    <div className="small" data-testid="launch-terms" style={{ lineHeight: 1.6 }}>
      {termsInWords(terms, members).map((line) => (
        <div key={line}>{line}</div>
      ))}
    </div>
  )
}

export function LaunchPage({ token }: { token: Address | null }) {
  return (
    <div className="narrow stack-l">
      <div>
        <h2>Sealed launch</h2>
        <p className="muted">
          A new token that nobody can buy on OpenFour until your round has made the first buy. One form and one button; your wallet confirms three transactions.
        </p>
      </div>
      {token ? <Guide key={token} token={token} /> : <Start />}
      <details className="more">
        <summary>How this works</summary>
        <ul className="small muted" style={{ margin: '10px 0 0', paddingLeft: 18, lineHeight: 1.6 }}>
          <li>The token carries Shoal's trade module. Until the round you name has bought, OpenFour refuses every other buy and every sell.</li>
          <li>Only your wallet can name the round, once, and only a round of yours for this token whose tickets are still sold.</li>
          <li>
            The round must need at least {OPENING_RULES.minWallets} different wallets, let no wallet take more than a tenth of its tickets, and pay shares in two or more parts over
            at least an hour. These rules count wallets, not people; the wallets that pay for tickets are public.
          </li>
          <li>If that round fails or none is named, the token opens to everyone when the sealed time runs out.</li>
          {rostersAt && (
            <li>
              The launch can be bound to a <a href="#/rosters">roster</a>: a list of members kept by another address than yours. Its opening round then carries exactly that list,
              with room for every member, and you can neither add a wallet or a code of your own nor leave a member out.
            </li>
          )}
        </ul>
        <p className="small" style={{ marginTop: 8 }}>
          <a href="#/how">More on how it works</a>
        </p>
      </details>
    </div>
  )
}

/// With nothing created yet: the token and its opening round on one form, and one button that sends all three transactions.
function Start() {
  const { session } = useWallet()
  const toast = useToast()
  const [connect, setConnect] = useState(false)
  const [name, setName] = useState('')
  const [symbol, setSymbol] = useState('')
  const [sealedFor, setSealedFor] = useState(86400)
  const [busy, setBusy] = useState(false)
  const [terms, setTerms] = useState<CreationTerms | null | undefined>(undefined)
  const [existing, setExisting] = useState('')
  const [lines, setLines] = useState<Record<StepName, Line>>({ create: 'wait', round: 'wait', name: 'wait' })
  const [sent, setSent] = useState<Sent>({})
  const [changing, setChanging] = useState(false)
  const round = useRoundTerms({ kind: 'sealed', draft: { sealedFor } })
  const typed = readAddress(existing)
  const started = loadStarted()
  const conf = network.sealed
  useEffect(() => {
    if (!conf) return
    let live = true
    readCreationTerms(publicClient, network.registry, BigInt(conf.presetId)).then(
      (t) => live && setTerms(t),
      () => live && setTerms(null),
    )
    return () => {
      live = false
    }
  }, [conf])

  // Who gives the signature OpenFour's Core asks for: the network's relayer where it says it signs launches, or the connected wallet if it is the signer itself.
  const [relayerSigns, setRelayerSigns] = useState<boolean | undefined>(undefined)
  useEffect(() => {
    let live = true
    const relayer = getRelayer()
    if (!relayer?.launchSignature) return setRelayerSigns(false)
    relayer.info().then(
      (i) => live && setRelayerSigns(i.signsLaunches === true),
      () => live && setRelayerSigns(false),
    )
    return () => {
      live = false
    }
  }, [])
  const walletIsSigner = !!session && !!terms && session.address.toLowerCase() === terms.signer.toLowerCase()
  const available = !!conf && !!terms && terms.presetOpen
  const canCreate = available && (relayerSigns === true || walletIsSigner)
  const nameOk = name.trim().length > 0 && name.trim().length <= 32 && /^[\x20-\x7e]+$/.test(name.trim())
  const symbolOk = /^[A-Za-z0-9]{1,10}$/.test(symbol.trim())
  // Everything that can be checked before the token exists is checked before the first transaction.
  const problem = !nameOk ? 'Enter the token name.' : !symbolOk ? 'Enter a symbol of up to 10 letters and digits.' : round.problem
  const chosen = round.chosen
  // A roster's codes are sent as the round's private invitations, a hundred to a transaction like any other.
  const asks = confirmations(STEPS, {
    invited: round.listSize.invited,
    perInviteCall: MAX_INVITES_PER_CALL,
    codes: round.listSize.codes,
    perCodeCall: MAX_INVITATIONS_PER_CALL,
    signsCreation: relayerSigns === false && walletIsSigner,
  })

  const createToken = async (who: Session, t: CreationTerms, roundTerms: RoundTerms): Promise<{ hash: string; token: Address }> => {
    const ctx = { publicClient, wallet: who.wallet }
    const amounts = { presetId: BigInt(conf!.presetId), maxSupply: BigInt(conf!.maxSupply), saleAmount: BigInt(conf!.saleAmount), raiseAmount: BigInt(conf!.raiseAmount) }
    // Bound to the chosen roster for good, or to none.
    const roster = roundTerms.roster
    const asked = { name: name.trim(), symbol: symbol.trim().toUpperCase(), sealedFor }
    let made: { hash: string; token: Address }
    const ask = getRelayer()?.launchSignature
    if (relayerSigns && ask) {
      const request = { creator: who.address, ...asked, ...(roster !== undefined ? { roster } : {}) }
      const signed = await ask(request)
      // The wallet sends the creation it asked for and no other.
      if (!isLaunchAskedFor(signed, t.wrappedNative, amounts, request)) throw new Error('The relayer signed another creation than the one asked for. Nothing was sent.')
      made = await sendCreation(ctx, t.core, signed.createArgs, signed.signature)
    } else {
      // Where the network has no rosters, its preset carries the module from before them, which reads two values and not three.
      const creation = sealedLaunchOf(t.wrappedNative, { ...amounts, ...asked, roster: BigInt(roster ?? 0) }, who.address, rostersAt === null)
      made = await createOnOpenFour(ctx, t.core, creation, (raw: Hex) => who.wallet.signMessage({ account: who.wallet.account!, message: { raw } }))
    }
    // From here the launch can be picked up again: its address, its first transaction and the round's terms are kept.
    saveSent(made.token, { create: made.hash })
    saveTerms(made.token, roundTerms)
    addStarted({ token: made.token, symbol: asked.symbol, opener: who.address })
    return made
  }

  const launch = async () => {
    if (!session || !conf || !terms || !canCreate || problem || !chosen) return
    setBusy(true)
    setSent({})
    setLines({ create: 'wait', round: 'wait', name: 'wait' })
    const out = await runLaunch(
      { token: null, round: null, named: false },
      {
        create: () => createToken(session, terms, chosen),
        round: async (token) => {
          const made = await openChosenRound(session.wallet, token, chosen)
          saveSent(token, { round: made.hash })
          return made
        },
        name: async (token, id) => {
          const hash = await nameChosenRound(session.wallet, token, id)
          saveSent(token, { name: hash })
          dropTerms(token)
          return hash
        },
      },
      (step, state, hash) => {
        setLines((l) => ({ ...l, [step]: state === 'start' ? 'now' : 'done' }))
        if (hash) setSent((s) => ({ ...s, [step]: hash }))
      },
    )
    setBusy(false)
    const made = symbol.trim().toUpperCase()
    if (!out.failed) toast({ kind: 'good', text: `${made} is launched, sealed. Round ${out.round} is its opening round.`, hash: out.sent.name })
    else {
      setLines((l) => ({ ...l, [out.failed!]: 'failed' }))
      toast({ kind: 'bad', text: out.token ? `${reason(out.error)} ${made} is created: press Continue to finish its launch.` : reason(out.error) })
    }
    // Whatever was left unsent, the token's own page takes up from what the chain says.
    if (out.token) window.location.hash = `#/launch/${out.token}`
  }

  return (
    <>
      <section className="card stack-l" data-testid="launch-form">
        {!conf || terms === null || (terms && !terms.presetOpen) ? (
          <div className="note warn" data-testid="launch-unavailable">
            A sealed token cannot be created on {network.name}: OpenFour has not registered the sealed-opening module here.
          </div>
        ) : terms === undefined || relayerSigns === undefined ? (
          <p className="muted">Asking OpenFour…</p>
        ) : (
          <>
            {!relayerSigns && !walletIsSigner && (
              <div className="note warn" data-testid="launch-signer-only">
                On {network.name}, OpenFour creates a token only with the signature of its signer, <Addr address={terms.signer} />, so only that wallet can create the token here.{' '}
                {session ? 'The connected wallet is not it. ' : ''}With a token that was created for your wallet, continue below.
                {network.launchRound !== undefined && (
                  <>
                    {' '}
                    <a href={`#/round/${network.launchRound}`}>Round {network.launchRound}</a> is a launch that was run this way.
                  </>
                )}
              </div>
            )}
            {(relayerSigns || walletIsSigner) && (
              <>
                <div className="grid-form">
                  <label className="field">
                    <span>Token name</span>
                    <input type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={32} placeholder="Tide" disabled={busy} data-testid="launch-name" />
                  </label>
                  <label className="field">
                    <span>Symbol</span>
                    <input type="text" value={symbol} onChange={(e) => setSymbol(e.target.value)} maxLength={10} placeholder="TIDE" disabled={busy} data-testid="launch-symbol" />
                    <div className="hint">Up to 10 letters and digits.</div>
                  </label>
                </div>
                <div>
                  <span className="label">Sealed for at most</span>
                  <div className="seg" data-testid="launch-sealed-for">
                    {sealedTimes.map(([text, s]) => (
                      <button key={s} type="button" className={sealedFor === s ? 'on' : ''} onClick={() => setSealedFor(s)} disabled={busy}>
                        {text}
                      </button>
                    ))}
                  </div>
                  <div className="hint">
                    If your round has not bought by then, the token opens to everyone. The token names only a round whose buy must be made within this time.
                  </div>
                </div>
                <div className="stack">
                  <span className="label">Its opening round</span>
                  {chosen ? (
                    <TermsInWords terms={chosen} members={chosen.roster !== undefined ? round.listSize.codes : undefined} />
                  ) : (
                    <div className="small muted" data-testid="launch-terms">
                      The round's terms are not complete. Check them below.
                    </div>
                  )}
                  <details className="more" open={changing} onToggle={(e) => setChanging(e.currentTarget.open)}>
                    <summary data-testid="launch-change-terms">Change the round's terms</summary>
                    <fieldset className="plain stack-l" style={{ marginTop: 16 }} disabled={busy} data-testid="launch-round-terms">
                      {round.fields}
                    </fieldset>
                  </details>
                </div>
                <div className="note">
                  <b>None of this can be changed later.</b> The connected wallet becomes the token's opener, and the round with these terms becomes the only one that can make the
                  first buy. The token is priced in {network.currency}.
                </div>
                {relayerSigns && (
                  <p className="hint" data-testid="launch-signed-by">
                    OpenFour takes a new token only with its signer's signature. On this test network the relayer signs the creation in OpenFour's place; on OpenFour's own set
                    OpenFour signs.
                  </p>
                )}
                <div className="stack">
                  <p className="small muted" data-testid="launch-asks">
                    Launch sends three transactions, one after the other
                    {session?.kind === 'demo' ? '. A demo wallet confirms them by itself.' : `: your wallet asks you to confirm ${times(asks)}.`} If one is not sent, nothing is
                    lost: the launch continues from where it stopped.
                  </p>
                  <Checklist lines={lines} sent={sent} session={session} />
                  {session ? (
                    <button type="button" className="btn primary big wide" onClick={() => void launch()} disabled={!canCreate || problem !== null || busy} data-testid="launch-go">
                      <Busy busy={busy}>{busy ? 'Launching…' : 'Launch'}</Busy>
                    </button>
                  ) : (
                    <button type="button" className="btn primary big wide" onClick={() => setConnect(true)} data-testid="launch-connect">
                      Connect a wallet to launch
                    </button>
                  )}
                  {session && problem && !busy && (
                    <div className="hint" data-testid="launch-why">
                      {problem}
                    </div>
                  )}
                </div>
              </>
            )}
          </>
        )}
        <details className="more" open={!canCreate && terms !== undefined && relayerSigns !== undefined ? true : undefined}>
          <summary data-testid="launch-continue">Continue a launch already started</summary>
          <div className="stack" style={{ marginTop: 12 }}>
            {started.length > 0 && (
              <div className="row">
                {started.map((s) => (
                  <a key={s.token} className="btn small" href={`#/launch/${s.token}`} title={s.token}>
                    {s.symbol} · {short(s.token)}
                  </a>
                ))}
              </div>
            )}
            <label className="field">
              <span>Address of the sealed token</span>
              <input
                type="text"
                value={existing}
                onChange={(e) => setExisting(e.target.value)}
                placeholder="0x…"
                spellCheck={false}
                className={typed.error ? 'bad' : ''}
                data-testid="launch-token"
              />
              {typed.error && <div className="hint bad">{typed.error}</div>}
            </label>
            <div>
              <a
                className={`btn${typed.address ? '' : ' off'}`}
                href={typed.address ? `#/launch/${typed.address}` : undefined}
                aria-disabled={!typed.address}
                data-testid="launch-token-go"
              >
                Continue
              </a>
            </div>
          </div>
        </details>
      </section>
      {connect && <WalletModal onClose={() => setConnect(false)} />}
    </>
  )
}

/// A token that exists. Everything shown is read from the chain, so the page can be reloaded or opened elsewhere at
/// any point; what is left of the launch is on one button.
function Guide({ token }: { token: Address }) {
  const { session } = useWallet()
  const toast = useToast()
  const now = useNow()
  const [connect, setConnect] = useState(false)
  const [state, setState] = useState<{ launch: LaunchState | null; info: TokenInfo | null } | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [sent, setSent] = useState<Sent>(() => loadSent(token))
  /// The round's terms as they were chosen when the launch was started in this browser, if they are still here.
  const [saved, setSaved] = useState<RoundTerms | null>(() => loadTerms(token))
  const [busy, setBusy] = useState(false)
  const [running, setRunning] = useState<StepName | null>(null)
  const load = useCallback(
    () =>
      Promise.all([readLaunch(publicClient, network.registry, network.shoal, token), readToken(publicClient, token).catch(() => null)]).then(
        ([launch, info]) => {
          setState({ launch, info })
          setError(null)
        },
        (e: Error) => setError(e.message?.split('\n')[0] ?? 'The network did not answer.'),
      ),
    [token],
  )
  useEffect(() => {
    void load()
    const timer = window.setInterval(() => document.visibilityState === 'visible' && void load(), 6_000)
    return () => window.clearInterval(timer)
  }, [load])
  // The roster the token is bound to, as the chain has it; none for most launches.
  const boundTo = state?.launch?.sealed.roster ?? 0n
  const { roster: bound } = useRoster(boundTo !== 0n ? boundTo : null, state?.launch?.sealed.rosters ?? null)
  // Once the launch is named, wherever that was done, the terms kept for it have served.
  const isNamed = !!state?.launch?.opening
  useEffect(() => {
    if (!isNamed) return
    dropTerms(token)
    setSaved(null)
  }, [isNamed, token])

  if (state === undefined) return error ? <div className="note bad">The network did not answer: {error}</div> : <div className="empty">Reading the launch…</div>
  const { launch, info } = state
  if (!launch) {
    return (
      <div className="card stack" data-testid="launch-not-sealed">
        <h3>This is not a sealed launch</h3>
        <p className="muted">
          <Addr address={token} head={10} tail={8} /> was not created on OpenFour with the sealed-opening module of this Shoal contract.
        </p>
        <div>
          <a className="btn" href="#/launch">
            Start a sealed launch
          </a>
        </div>
      </div>
    )
  }
  const { sealed, opening, candidate, unfit } = launch
  const symbol = info?.symbol ?? 'the token'
  const over = now >= Number(sealed.sealedUntil)
  const isOpener = session?.address.toLowerCase() === sealed.opener.toLowerCase()
  const round = opening ?? candidate
  const named = opening !== null
  // A round of the opener's that closed before it was named can no longer be the opening round.
  const missed = !named && !candidate && launch.rounds.length > 0
  const closesIn = round ? Number(round.commitEnd) - now : 0

  /// Sends what is left of the launch from `from`: the round with `terms` and its naming, or the naming alone.
  const resume = async (from: Progress, terms: RoundTerms | null) => {
    if (!session) return
    setBusy(true)
    const out = await runLaunch(
      from,
      {
        create: () => Promise.reject(new Error('The token is already created.')),
        round: (t) => (terms ? openChosenRound(session.wallet, t, terms) : Promise.reject(new Error("Choose the round's terms first."))),
        name: (t, id) => nameChosenRound(session.wallet, t, id),
      },
      (step, at, hash) => {
        setRunning(at === 'start' ? step : null)
        if (hash) setSent(saveSent(token, { [step]: hash }))
      },
    )
    setRunning(null)
    if (out.named) {
      dropTerms(token)
      setSaved(null)
      toast({ kind: 'good', text: `Round ${out.round} is the opening round of ${symbol}.`, hash: out.sent.name })
    } else {
      toast({ kind: 'bad', text: out.failed === 'name' && out.sent.round ? `Round ${out.round} is open. ${reason(out.error)} Press Continue to name it.` : reason(out.error) })
    }
    await load()
    setBusy(false)
  }
  // What the token is bound to is the chain's to say, whatever was kept here: the terms name its roster, or none.
  const { roster: _kept, ...unbound } = saved ?? ({} as RoundTerms)
  const terms: RoundTerms | null = !saved ? null : sealed.roster !== 0n ? { ...unbound, invited: [], invitations: [], roster: Number(sealed.roster) } : unbound
  const left = stepsLeft({ token, round: candidate?.id ?? null, named })
  const asks = confirmations(left, {
    invited: terms?.invited.length,
    perInviteCall: MAX_INVITES_PER_CALL,
    codes: sealed.roster !== 0n ? (bound?.size ?? 0) : terms?.invitations.length,
    perCodeCall: MAX_INVITATIONS_PER_CALL,
  })
  const continueButton = (from: Progress, terms: RoundTerms | null) => (
    <button type="button" className="btn primary big wide" onClick={() => void resume(from, terms)} disabled={busy} data-testid="launch-resume">
      <Busy busy={busy}>{busy ? 'Sending…' : 'Continue'}</Busy>
    </button>
  )

  const needOpener = !session ? (
    <button type="button" className="btn primary wide" onClick={() => setConnect(true)} data-testid="launch-connect">
      Connect the wallet that created the token
    </button>
  ) : (
    <div className="note warn" data-testid="launch-not-opener">
      Only the token's opener, <Addr address={sealed.opener} />, can do this. Connect that wallet.
    </div>
  )
  // The form for a round with other terms, or where the chosen ones are not in this browser. Its press opens the round and goes on to name it.
  const form = (
    <RoundForm
      kind="sealed"
      launch={{ token, sealed }}
      submit="Open the round and name it"
      onOpened={async (id, hash) => {
        setSent(saveSent(token, { round: hash }))
        dropTerms(token)
        setSaved(null)
        await resume({ token, round: id, named: false }, null)
      }}
    />
  )

  return (
    <>
      <Step n={1} title={titles.create} state="done" tx={sent.create}>
        <p data-testid="launch-token-line">
          <b>{symbol}</b> <span className="muted">{info ? `(${info.name}) ` : ''}is created.</span>{' '}
          <span className="muted">
            {sealed.opened
              ? 'Its opening round has bought, and it trades freely.'
              : over
                ? `Its sealed time ended ${when(sealed.sealedUntil)}.`
                : `Sealed until ${when(sealed.sealedUntil)} at the latest.`}
          </span>
        </p>
        <FullAddress address={token} label="Token address" testid="launch-token-address" />
        {sealed.roster !== 0n && (
          <p className="small muted" data-testid="launch-roster">
            Bound to <a href={`#/roster/${sealed.roster}`}>roster {sealed.roster.toString()}</a>
            {bound ? (
              <>
                {' '}
                ({bound.name}), kept by <Addr address={bound.keeper} />, with {bound.size} member{bound.size === 1 ? '' : 's'}
              </>
            ) : null}
            . Only its members can take tickets in the opening round, and the opener cannot add anyone.
          </p>
        )}
      </Step>

      <Step n={2} title={titles.round} state={round ? 'done' : 'now'} tx={round ? sent.round : undefined} note={running === 'round' ? asking(session) : undefined}>
        {round ? (
          <p data-testid="launch-round-line">
            <a href={`#/round/${round.id}`}>Round {round.id.toString()}</a>{' '}
            <span className="muted">
              {round.state === 'Open' ? 'is open for' : 'was opened for'} {symbol}
              {round.state === 'Open' && closesIn > 0 ? `; its sale closes in ${duration(closesIn)}.` : '.'}
            </span>
          </p>
        ) : over ? (
          <div className="note warn" data-testid="launch-over">
            The sealed time is over and no opening round was named: {symbol} is open to everyone, and a round can no longer be its first buy.
          </div>
        ) : !isOpener ? (
          needOpener
        ) : (
          <>
            {unfit && (
              <div className="note warn" data-testid="launch-unfit">
                Your round {unfit.round.id.toString()} cannot be the opening round. {unfit.why} Open another below.
              </div>
            )}
            {missed && !unfit && (
              <div className="note warn" data-testid="launch-missed">
                Your round {launch.rounds[0]!.id.toString()} closed before it was named, so it cannot be the opening round. Open another.
              </div>
            )}
            {terms ? (
              <>
                <p className="muted" data-testid="launch-left">
                  The launch stopped before the round was opened. Continue opens it with the terms you chose and names it as the opening round, once and for good
                  {session?.kind === 'demo' ? '.' : `: your wallet asks ${times(asks)}.`}
                </p>
                <TermsInWords terms={terms} members={bound?.size} />
                {continueButton({ token, round: null, named: false }, terms)}
                <details className="more">
                  <summary data-testid="launch-change-terms">Change the round's terms</summary>
                  <div style={{ marginTop: 16 }}>{form}</div>
                </details>
              </>
            ) : (
              <>
                <p className="muted" data-testid="launch-left">
                  Choose the round's terms. One press opens the round and names it as the opening round
                  {session?.kind === 'demo' ? '.' : `: your wallet asks ${times(asks)}.`}
                </p>
                {form}
              </>
            )}
          </>
        )}
      </Step>

      <Step n={3} title={titles.name} state={named ? 'done' : round ? 'now' : 'wait'} tx={named ? sent.name : undefined} note={running === 'name' ? asking(session) : undefined}>
        {named ? (
          <>
            <p data-testid="launch-named-line">
              <a href={`#/round/${opening.id}`}>Round {opening.id.toString()}</a>{' '}
              <span className="muted">
                {sealed.opened
                  ? `made the first buy of ${symbol}.`
                  : opening.state === 'Failed'
                    ? `was named and did not buy. No other round can take its place: ${symbol} ${over ? 'opened' : 'opens'} to everyone ${when(sealed.sealedUntil)}.`
                    : `is the opening round, for good. Until it buys, OpenFour refuses every other buy of ${symbol}.`}
              </span>
            </p>
            {!sealed.opened && opening.state !== 'Failed' && (
              <>
                <p className="small muted" data-testid="launch-needs">
                  Send the round's link to {sealed.roster !== 0n ? "the roster's members" : 'the wallets that should take tickets'}. The round buys only if{' '}
                  {opening.minWallets > 0 ? `at least ${opening.minWallets} different wallets take ` : 'it sells '}
                  {opening.minTickets} tickets or more; otherwise every ticket is paid back. When the sale closes, anyone can press the buy on the round's page.
                  {network.demo && opening.minWallets > network.demo.wallets.length
                    ? ` The ${network.demo.wallets.length} demo wallets alone are too few to fill it${
                        network.launchRound !== undefined && network.launchRound !== Number(opening.id) ? `; round ${network.launchRound} is a launch that was run in full` : ''
                      }.`
                    : ''}
                </p>
                <div>
                  <a className="btn primary" href={`#/round/${opening.id}`} data-testid="launch-open-round">
                    Open round {opening.id.toString()}
                  </a>
                </div>
              </>
            )}
          </>
        ) : candidate ? (
          <>
            <div className="note warn">
              <b>Once, and it cannot be undone.</b> Only round {candidate.id.toString()} will be able to make the first buy of {symbol}. Continue names it as the opening round; do
              it before its sale closes, in {duration(closesIn)}. Until then no round can buy.
            </div>
            {isOpener ? continueButton({ token, round: candidate.id, named: false }, null) : needOpener}
          </>
        ) : null}
      </Step>
      {connect && <WalletModal onClose={() => setConnect(false)} />}
    </>
  )
}
