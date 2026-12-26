import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { Address, Hex } from 'viem'
import * as actions from '../../../sdk/src/actions'
import { OPENING_RULES } from '../../../sdk/src/openfour'
import { createSealedToken, isLaunchAskedFor, readCreationTerms, readLaunch, sendCreation, type CreationTerms, type LaunchState } from '../../../sdk/src/launch'
import { readToken, type TokenInfo } from '../../../sdk/src/round'
import { WalletModal } from '../components/Header'
import { Addr, Busy, FullAddress, Tx, useToast } from '../components/ui'
import { network } from '../config'
import { publicClient } from '../lib/chain'
import { duration, readAddress, reason, short, when } from '../lib/format'
import { useNow } from '../lib/hooks'
import { getRelayer } from '../lib/relayer'
import { useWallet } from '../lib/wallet'
import { RoundForm } from './NewRound'

const sealedTimes: [string, number][] = [
  ['1 day', 86400],
  ['3 days', 259200],
  ['7 days', 604800],
  ['14 days', 1209600],
]

/// The transactions of a launch made in this browser, kept so that the guide
/// can link them after a reload. What step the launch is at is read from the
/// chain, never from here.
type Sent = { create?: string; round?: string; name?: string }
const sentKey = (token: string) => `shoal.launch.${network.chainId}.${network.shoal.toLowerCase()}.${token.toLowerCase()}`
function loadSent(token: string): Sent {
  try {
    return JSON.parse(localStorage.getItem(sentKey(token)) ?? '{}') as Sent
  } catch {
    return {}
  }
}
function saveSent(token: string, patch: Sent): Sent {
  const next = { ...loadSent(token), ...patch }
  try {
    localStorage.setItem(sentKey(token), JSON.stringify(next))
  } catch {
    // Without storage the links are there for as long as the page is open.
  }
  return next
}
/// The tokens created from this browser, newest first, so that a launch can be picked up without its address at hand.
type Started = { token: Address; symbol: string; opener: Address }
const startedKey = `shoal.launches.${network.chainId}.${network.shoal.toLowerCase()}`
function loadStarted(): Started[] {
  try {
    const all = JSON.parse(localStorage.getItem(startedKey) ?? '[]') as Started[]
    return Array.isArray(all) ? all.filter((s) => /^0x[0-9a-fA-F]{40}$/.test(s?.token)) : []
  } catch {
    return []
  }
}

type StepState = 'done' | 'now' | 'wait'
function Step({ n, title, state, tx, children }: { n: number; title: string; state: StepState; tx?: string; children?: ReactNode }) {
  return (
    <section className={`card gstep ${state}`} data-testid={`launch-step-${n}`} data-state={state}>
      <div className="gstep-head">
        <span className="gstep-mark" aria-hidden="true">
          {state === 'done' ? '✓' : n}
        </span>
        <h3>{title}</h3>
        {state === 'done' && <span className="sr-only">Done</span>}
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

export function LaunchPage({ token }: { token: Address | null }) {
  return (
    <div className="narrow stack-l">
      <div>
        <h2>Sealed launch</h2>
        <p className="muted">A new token that nobody can buy on OpenFour until your round has made the first buy. Three steps, one transaction each.</p>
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
        </ul>
        <p className="small" style={{ marginTop: 8 }}>
          <a href="#/how">More on how it works</a>
        </p>
      </details>
    </div>
  )
}

/// Step 1, with nothing created yet: the token.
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
  const fieldsOk = name.trim().length > 0 && name.trim().length <= 32 && /^[\x20-\x7e]+$/.test(name.trim()) && /^[A-Za-z0-9]{1,10}$/.test(symbol.trim())

  const create = async () => {
    if (!session || !conf || !terms || !canCreate || !fieldsOk) return
    setBusy(true)
    try {
      const ctx = { publicClient, wallet: session.wallet }
      const amounts = { presetId: BigInt(conf.presetId), maxSupply: BigInt(conf.maxSupply), saleAmount: BigInt(conf.saleAmount), raiseAmount: BigInt(conf.raiseAmount) }
      const asked = { name: name.trim(), symbol: symbol.trim().toUpperCase(), sealedFor }
      let made: { hash: string; token: Address }
      const ask = getRelayer()?.launchSignature
      if (relayerSigns && ask) {
        const request = { creator: session.address, ...asked }
        const signed = await ask(request)
        // The wallet sends the creation it asked for and no other.
        if (!isLaunchAskedFor(signed, terms.wrappedNative, amounts, request)) throw new Error('The relayer signed another creation than the one asked for. Nothing was sent.')
        made = await sendCreation(ctx, terms.core, signed.createArgs, signed.signature)
      } else {
        made = await createSealedToken(ctx, terms, { ...amounts, ...asked }, (raw: Hex) => session.wallet.signMessage({ account: session.wallet.account!, message: { raw } }))
      }
      saveSent(made.token, { create: made.hash })
      try {
        localStorage.setItem(startedKey, JSON.stringify([{ token: made.token, symbol: asked.symbol, opener: session.address }, ...loadStarted()].slice(0, 20)))
      } catch {
        // The address is in the page's own link from here on.
      }
      toast({ kind: 'good', text: `${asked.symbol} is created, sealed.`, hash: made.hash })
      window.location.hash = `#/launch/${made.token}`
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Step n={1} title="Create the token" state="now">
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
                On {network.name}, OpenFour creates a token only with the signature of its signer, <Addr address={terms.signer} />, so only that wallet can do this step here.{' '}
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
                    <input type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={32} placeholder="Tide" data-testid="launch-name" />
                  </label>
                  <label className="field">
                    <span>Symbol</span>
                    <input type="text" value={symbol} onChange={(e) => setSymbol(e.target.value)} maxLength={10} placeholder="TIDE" data-testid="launch-symbol" />
                    <div className="hint">Up to 10 letters and digits.</div>
                  </label>
                </div>
                <div>
                  <span className="label">Sealed for at most</span>
                  <div className="seg" data-testid="launch-sealed-for">
                    {sealedTimes.map(([text, s]) => (
                      <button key={s} type="button" className={sealedFor === s ? 'on' : ''} onClick={() => setSealedFor(s)}>
                        {text}
                      </button>
                    ))}
                  </div>
                  <div className="hint">
                    If your round has not bought by then, the token opens to everyone. The token names only a round whose buy must be made within this time.
                  </div>
                </div>
                <div className="note">
                  <b>This cannot be changed later.</b> The connected wallet becomes the token's opener: the only one that can name its opening round. The token is priced in{' '}
                  {network.currency}.
                </div>
                {relayerSigns && (
                  <p className="hint" data-testid="launch-signed-by">
                    OpenFour takes a new token only with its signer's signature. On this test network the relayer signs the creation in OpenFour's place; on OpenFour's own set
                    OpenFour signs.
                  </p>
                )}
                {session ? (
                  <button type="button" className="btn primary big wide" onClick={() => void create()} disabled={!canCreate || !fieldsOk || busy} data-testid="launch-create">
                    <Busy busy={busy}>{busy ? 'Creating…' : 'Create the token'}</Busy>
                  </button>
                ) : (
                  <button type="button" className="btn primary big wide" onClick={() => setConnect(true)} data-testid="launch-connect">
                    Connect a wallet to create the token
                  </button>
                )}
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
      </Step>
      <Step n={2} title="Open its round" state="wait" />
      <Step n={3} title="Name it as the opening round" state="wait" />
      {connect && <WalletModal onClose={() => setConnect(false)} />}
    </>
  )
}

/// Steps 2 and 3 for a token that exists. Everything shown is read from the chain, so the page can be reloaded or opened elsewhere at any point.
function Guide({ token }: { token: Address }) {
  const { session } = useWallet()
  const toast = useToast()
  const now = useNow()
  const [connect, setConnect] = useState(false)
  const [state, setState] = useState<{ launch: LaunchState | null; info: TokenInfo | null } | undefined>(undefined)
  const [error, setError] = useState<string | null>(null)
  const [sent, setSent] = useState<Sent>(() => loadSent(token))
  const [busy, setBusy] = useState(false)
  const load = useCallback(() => {
    Promise.all([readLaunch(publicClient, network.registry, network.shoal, token), readToken(publicClient, token).catch(() => null)]).then(
      ([launch, info]) => {
        setState({ launch, info })
        setError(null)
      },
      (e: Error) => setError(e.message?.split('\n')[0] ?? 'The network did not answer.'),
    )
  }, [token])
  useEffect(() => {
    load()
    const timer = window.setInterval(() => document.visibilityState === 'visible' && load(), 6_000)
    return () => window.clearInterval(timer)
  }, [load])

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

  const nameIt = async () => {
    if (!session || !candidate) return
    setBusy(true)
    try {
      const hash = await actions.nameOpeningRound({ publicClient, wallet: session.wallet, shoal: network.shoal }, sealed.module, candidate.id)
      setSent(saveSent(token, { name: hash }))
      toast({ kind: 'good', text: `Round ${candidate.id} is the opening round of ${symbol}.`, hash })
      load()
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
    }
  }

  const needOpener = !session ? (
    <button type="button" className="btn primary wide" onClick={() => setConnect(true)} data-testid="launch-connect">
      Connect the wallet that created the token
    </button>
  ) : (
    <div className="note warn" data-testid="launch-not-opener">
      Only the token's opener, <Addr address={sealed.opener} />, can do this. Connect that wallet.
    </div>
  )

  return (
    <>
      <Step n={1} title="Create the token" state="done" tx={sent.create}>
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
      </Step>

      <Step n={2} title="Open its round" state={round ? 'done' : 'now'} tx={round ? sent.round : undefined}>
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
            <RoundForm
              kind="sealed"
              launch={{ token, sealed }}
              onOpened={(id, hash) => {
                setSent(saveSent(token, { round: hash }))
                toast({ kind: 'good', text: `Round ${id} is open. Name it as the opening round next.`, hash })
                load()
              }}
            />
          </>
        )}
      </Step>

      <Step n={3} title="Name it as the opening round" state={named ? 'done' : round ? 'now' : 'wait'} tx={named ? sent.name : undefined}>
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
                  Send the round's link to the wallets that should take tickets. The round buys only if{' '}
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
              <b>Once, and it cannot be undone.</b> Only round {candidate.id.toString()} will be able to make the first buy of {symbol}. Name it before its sale closes, in{' '}
              {duration(closesIn)}; until then no round can buy.
            </div>
            {isOpener ? (
              <button type="button" className="btn primary big wide" onClick={() => void nameIt()} disabled={busy} data-testid="launch-name-round">
                <Busy busy={busy}>{busy ? 'Sending…' : `Name round ${candidate.id} as the opening round`}</Busy>
              </button>
            ) : (
              needOpener
            )}
          </>
        ) : null}
      </Step>
      {connect && <WalletModal onClose={() => setConnect(false)} />}
    </>
  )
}
