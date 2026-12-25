import { claimsInAll } from '../../../sdk/src/round'
import { useState } from 'react'
import { privateKeyToAccount } from 'viem/accounts'
import { ShoalCanvas } from '../components/Shoal'
import { StatePill, TokenBadge } from '../components/ui'
import { network } from '../config'
import { amount, duration, span } from '../lib/format'
import { liveState, useNow, useRounds, type RoundView } from '../lib/hooks'

export function Home() {
  const { data, error } = useRounds()
  const now = useNow()
  const [all, setAll] = useState(false)
  // Rounds that still take tickets or wait for their buy come first. Finished runs of the live demo all look alike:
  // the newest stays, the rest are folded away.
  const demoOpener = network.demo ? privateKeyToAccount(network.demo.wallets[0]!).address.toLowerCase() : null
  const live = (r: RoundView) => ['Open', 'Ready'].includes(liveState(r, now))
  const sorted = [...(data ?? [])].sort((a, b) => Number(live(b)) - Number(live(a)) || Number(b.id - a.id))
  const demoRuns = sorted.filter((r) => !live(r) && r.creator.toLowerCase() === demoOpener)
  const runs = demoRuns.slice(1)
  const shown = all ? sorted : sorted.filter((r) => !runs.includes(r))
  return (
    <>
      <section className="hero">
        <ShoalCanvas />
        <div className="hero-in">
          <h1>
            Buy together. <span>Hold privately.</span>
          </h1>
          <p className="lead" data-testid="lead">
            A round buys a token on OpenFour once, at one price for every ticket; each ticket then takes its share to an address nobody can tie to the wallet that paid.
          </p>
          <div className="row">
            {network.test && network.demo && (
              <a className="btn primary big" href="#/demo" data-testid="hero-demo">
                Watch the live demo
              </a>
            )}
            <a className={network.test && network.demo ? 'btn big' : 'btn primary big'} href="#/new" data-testid="hero-new">
              Open a round
            </a>
          </div>
        </div>
      </section>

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
              <RoundCard key={r.id.toString()} r={r} now={now} />
            ))}
          </div>
          {runs.length > 0 && (
            <p className="small muted" style={{ marginTop: 14 }}>
              {all
                ? `Showing all ${data.length} rounds, `
                : `${runs.length} finished run${runs.length === 1 ? '' : 's'} of the live demo ${runs.length === 1 ? 'is' : 'are'} not shown. `}
              <button type="button" className="btn small" onClick={() => setAll(!all)} data-testid="rounds-all">
                {all ? 'hide the runs of the live demo' : 'Show them'}
              </button>
              {all ? '.' : ''}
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
        <b style={{ color: 'var(--text)' }}>Sealed launch.</b> A token can be launched so that nobody buys it before its opening round does.{' '}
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

function RoundCard({ r, now }: { r: RoundView; now: number }) {
  const state = liveState(r, now)
  const pot = r.ticketSize * BigInt(r.tickets)
  const left =
    state === 'Open'
      ? `Closes in ${duration(Number(r.commitEnd) - now)}`
      : state === 'Ready'
        ? `Buy within ${duration(Number(r.executeEnd) - now)}`
        : state === 'Bought'
          ? `${r.spent} of ${claimsInAll(r)} claimed`
          : `${r.spent} of ${r.tickets} paid back`
  const fill =
    state === 'Open' || state === 'Ready'
      ? Math.min(100, (r.tickets / Math.max(r.minTickets, 1)) * 100)
      : r.tickets === 0
        ? 0
        : (r.spent / (state === 'Bought' ? claimsInAll(r) : r.tickets)) * 100
  return (
    <a className="card round-card stack" href={`#/round/${r.id}`} data-testid={`round-card-${r.id}`}>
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
