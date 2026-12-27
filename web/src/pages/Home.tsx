import { claimsInAll } from '../../../sdk/src/round'
import { useState } from 'react'
import { privateKeyToAccount } from 'viem/accounts'
import { ShoalCanvas } from '../components/Shoal'
import { Term } from '../components/Term'
import { StatePill, TokenBadge } from '../components/ui'
import { network } from '../config'
import { amount, duration, span } from '../lib/format'
import { liveState, useNow, useRounds, type RoundView } from '../lib/hooks'

export function Home() {
  const { data, error, partial } = useRounds()
  const now = useNow()
  const [all, setAll] = useState(false)
  // What a visitor came to see comes first: the launch that was run in full, then rounds that hold tickets and still
  // sell them or wait for their buy, then rounds that bought, then the rest: a round nobody has joined yet shows
  // nothing, however long it stays open. Rounds that closed without a buy, and all but the newest finished
  // run of the live demo, are folded away, however many visitors open. So are the other rounds for the launch's token
  // whose sale closed while the token was still sealed: they were opened to show that OpenFour refuses them the first
  // buy, and would read as rounds waiting for a buy next to the launch itself.
  const demoOpener = network.demo ? privateKeyToAccount(network.demo.wallets[0]!).address.toLowerCase() : null
  const pinned = (r: RoundView) => network.launchRound !== undefined && Number(r.id) === network.launchRound
  const live = (r: RoundView) => ['Open', 'Ready'].includes(liveState(r, now))
  const launch = (data ?? []).find(pinned)
  const sealedOut = (r: RoundView) =>
    launch !== undefined && launch.bought && !pinned(r) && !r.bought && r.token.toLowerCase() === launch.token.toLowerCase() && r.commitEnd <= launch.boughtAt
  const rank = (r: RoundView) => (pinned(r) ? 0 : live(r) && r.tickets > 0 ? 1 : r.bought ? 2 : 3)
  const sorted = [...(data ?? [])].sort((a, b) => rank(a) - rank(b) || Number(b.id - a.id))
  const demoRuns = sorted.filter((r) => !live(r) && !pinned(r) && r.creator.toLowerCase() === demoOpener)
  const older = sorted.filter((r) => !pinned(r) && (sealedOut(r) || (!live(r) && (!r.bought || demoRuns.indexOf(r) > 0))))
  const shown = all ? sorted : sorted.filter((r) => !older.includes(r))
  return (
    <>
      <section className="hero">
        <ShoalCanvas />
        <div className="hero-in">
          <h1>
            Buy together. <span>Hold privately.</span>
          </h1>
          <p className="lead" data-testid="lead">
            A <Term word="round" /> buys a token on OpenFour once, at one price for every <Term word="ticket" />; each ticket then takes its share to an address nobody can tie to
            the wallet that paid.
          </p>
          <div className="row">
            {/* The demo shows the whole thing with one press, so it leads; the launch that was run in full comes next. */}
            {network.test && network.demo && (
              <a className="btn primary big" href="#/demo" data-testid="hero-demo">
                Watch a whole round run, live
              </a>
            )}
            {network.launchRound !== undefined && (
              <a className={network.test && network.demo ? 'btn big' : 'btn primary big'} href={`#/round/${network.launchRound}`} data-testid="hero-launch">
                See the sealed launch, round {network.launchRound}
              </a>
            )}
            <a className={(network.test && network.demo) || network.launchRound !== undefined ? 'btn big' : 'btn primary big'} href="#/new" data-testid="hero-new">
              Open a round
            </a>
          </div>
        </div>
      </section>

      {network.rosters && (
        <p className="card flat small home-line" data-testid="home-rosters">
          <b>
            <Term word="roster">Rosters</Term>.
          </b>{' '}
          A launch can be bound to a list of members kept by someone other than the launcher, so the launcher cannot hand the first buy to wallets of their own.{' '}
          <a href="#/rosters">How rosters work</a>
          {network.rosterRound !== undefined && (
            <>
              {' · '}
              <a href={`#/round/${network.rosterRound}`} data-testid="home-rosters-round">
                See one: round {network.rosterRound}
              </a>
            </>
          )}
        </p>
      )}

      <div className="section-head">
        <div>
          <h2>Rounds</h2>
          <p>Read live from the contract on {network.name}.</p>
        </div>
      </div>

      {error && !data && <div className="note bad">The network did not answer: {error}</div>}
      {!data && !error && <div className="empty">Reading the rounds…</div>}
      {data && data.length === 0 && (
        <div className="empty">
          No round has been opened yet. <a href="#/new">Open the first one.</a>
        </div>
      )}
      {data && data.length > 0 && (
        <>
          <div className="grid-3" data-testid="rounds">
            {shown.map((r) => (
              <RoundCard key={r.id.toString()} r={r} now={now} pinned={pinned(r)} />
            ))}
          </div>
          {shown.length === 0 && !partial && <div className="empty">No round is open right now.</div>}
          {partial && (
            <p className="small muted" style={{ marginTop: 14 }} aria-live="polite">
              Reading the rest of the rounds…
            </p>
          )}
          {older.length > 0 && !partial && (
            <p className="small muted" style={{ marginTop: 14 }} data-testid="rounds-older">
              {all
                ? `Showing all ${data.length} rounds. `
                : `${older.length} older round${older.length === 1 ? ' is' : 's are'} not shown: rounds that closed without a buy${
                    older.some(sealedOut) ? ', rounds that closed while the launch token was still sealed' : ''
                  }, and earlier runs of the live demo. `}
              <button type="button" className="btn small" onClick={() => setAll(!all)} data-testid="rounds-all">
                {all ? 'Hide older' : 'Show older'}
              </button>
            </p>
          )}
        </>
      )}

      <section className="grid-3 steps" style={{ marginTop: 44 }}>
        <div className="card flat step">
          <h3>Take tickets</h3>
          <p>Every ticket costs the same. Your wallet pays; the ticket belongs to a key only you hold.</p>
        </div>
        <div className="card flat step">
          <h3>One buy for all</h3>
          <p>When the sale closes, the whole pot buys once. Nobody gets in ahead of anybody.</p>
        </div>
        <div className="card flat step">
          <h3>Claim anywhere</h3>
          <p>Prove you hold a ticket without showing which, and the tokens land on a new address.</p>
        </div>
      </section>
      <p className="small muted" style={{ marginTop: 16 }} data-testid="launch-card">
        <b style={{ color: 'var(--text)' }}>
          <Term word="sealed">Sealed</Term> launch.
        </b>{' '}
        A token can be launched so that nobody buys it before its opening round does.{' '}
        {network.launchRound !== undefined && (
          <>
            <a href={`#/round/${network.launchRound}`} data-testid="launch-link">
              Round {network.launchRound}
            </a>{' '}
            ran this way.{' '}
          </>
        )}
        <a href="#/launch" data-testid="launch-guide-link">
          Start one
        </a>{' '}
        or read <a href="#/how">how it works</a>.
      </p>
    </>
  )
}

function RoundCard({ r, now, pinned }: { r: RoundView; now: number; pinned: boolean }) {
  const state = liveState(r, now)
  const pot = r.ticketSize * BigInt(r.tickets)
  const left =
    state === 'Open'
      ? `Closes in ${duration(Number(r.commitEnd) - now)}`
      : state === 'Ready'
        ? `Buy within ${duration(Number(r.executeEnd) - now)}`
        : state === 'Bought'
          ? r.spent === claimsInAll(r)
            ? 'Every share claimed'
            : `${r.spent} claim${r.spent === 1 ? '' : 's'} made so far`
          : `${r.spent} of ${r.tickets} paid back`
  const fill =
    state === 'Open' || state === 'Ready'
      ? Math.min(100, (r.tickets / Math.max(r.minTickets, 1)) * 100)
      : state === 'Bought'
        ? 100
        : r.tickets === 0
          ? 0
          : (r.spent / r.tickets) * 100
  return (
    <a className="card round-card stack" href={`#/round/${r.id}`} data-testid={`round-card-${r.id}`}>
      {pinned && (
        <div className="small pinned" data-testid="round-pinned">
          The sealed launch, run in full
        </div>
      )}
      <div className="row between">
        <TokenBadge symbol={r.tokenInfo.symbol} name={r.tokenInfo.name} address={r.token} />
        <StatePill state={state} />
      </div>
      <div className="kv">
        <div>
          <span>Tickets</span>
          <b className="num">{r.tickets}</b>
        </div>
        <div>
          <span>Pot</span>
          <b className="num">
            {amount(pot, r.pay.decimals)} {r.pay.symbol}
          </b>
        </div>
      </div>
      <div className="bar" aria-hidden="true">
        <i style={{ width: `${fill}%` }} />
      </div>
      <div className="row between small muted">
        <span>
          Round {r.id.toString()}
          {r.invitations > 0 ? (
            <span data-testid={`invitation-mark-${r.id}`}> · by private invitation</span>
          ) : (
            r.invited > 0 && <span data-testid={`invited-mark-${r.id}`}> · invited wallets only</span>
          )}
          {r.parts > 1 && <span data-testid={`parts-mark-${r.id}`}> · paid in {r.parts} parts</span>}
          {r.claimDelay > 0 && <span data-testid={`delay-mark-${r.id}`}> · claims {span(r.claimDelay)} after the buy</span>}
        </span>
        <span>{left}</span>
      </div>
    </a>
  )
}
