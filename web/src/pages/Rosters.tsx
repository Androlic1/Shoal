import { useEffect, useMemo, useState } from 'react'
import { parseInvitationCodes } from '../../../sdk/src/keys'
import { readSealedLaunch } from '../../../sdk/src/openfour'
import { addMembers, createRoster, isRosterMember, MAX_MEMBERS_PER_CALL, MAX_ROSTER_MEMBERS, rosterNameProblem, type Roster } from '../../../sdk/src/rosters'
import { readRounds, readToken } from '../../../sdk/src/round'
import { WalletModal } from '../components/Header'
import { Term } from '../components/Term'
import { Addr, Busy, Copy, FullAddress, useToast } from '../components/ui'
import { network } from '../config'
import { publicClient } from '../lib/chain'
import { reason, short } from '../lib/format'
import { rostersAt, useRoster, useRosters } from '../lib/rosters'
import { obtainInvitation } from '../lib/vault'
import { useWallet } from '../lib/wallet'

const members = (n: number) => `${n} member${n === 1 ? '' : 's'}`

/// Said on both pages where the network has no Rosters contract.
function NotDeployed() {
  return (
    <div className="card stack" data-testid="rosters-unavailable">
      <h3>Rosters are not deployed on {network.name}</h3>
      <p className="muted">This network has no Rosters contract, so a launch here cannot be bound to a roster. Rounds and sealed launches work as before.</p>
    </div>
  )
}

function Intro() {
  return (
    <div>
      <h2>Rosters</h2>
      <p className="muted" style={{ maxWidth: 760, marginTop: 8 }} data-testid="rosters-intro">
        A launch can be bound to a list of members kept by someone other than the launcher, so the launcher cannot hand the first buy to wallets of their own. A{' '}
        <Term word="roster" /> is that list: public <a href="#/invite">invitation codes</a>, kept by one address, its <Term word="keeper" />, which can add to it and take nothing
        off.
      </p>
    </div>
  )
}

/// Every roster, and the one field that opens a new one.
export function RostersPage() {
  const { session } = useWallet()
  const toast = useToast()
  const { rosters, error, reload } = useRosters()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [connect, setConnect] = useState(false)
  if (!rostersAt)
    return (
      <div className="narrow stack-l">
        <Intro />
        <NotDeployed />
      </div>
    )
  const at = rostersAt
  const problem = rosterNameProblem(name.trim())
  const open = async () => {
    if (!session || problem) return
    setBusy(true)
    try {
      const made = await createRoster({ publicClient, wallet: session.wallet, rosters: at }, name.trim())
      toast({ kind: 'good', text: `Roster ${made.id} is open. This wallet keeps it.`, hash: made.hash })
      window.location.hash = `#/roster/${made.id}`
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
      reload()
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="narrow stack-l">
      <Intro />
      <div className="card stack" data-testid="rosters-list">
        {error && !rosters && <div className="note bad">The network did not answer: {error}</div>}
        {!rosters && !error && <p className="muted">Reading the rosters…</p>}
        {rosters && rosters.length === 0 && (
          <p className="muted" data-testid="rosters-none">
            No roster has been opened yet.
          </p>
        )}
        {rosters && rosters.length > 0 && (
          <ul className="list">
            {rosters.map((r) => (
              <li key={r.id.toString()} data-testid={`roster-row-${r.id}`}>
                <a href={`#/roster/${r.id}`} className="grow">
                  <b>{r.id.toString()}</b> · {r.name}
                </a>
                <span className="small muted">
                  kept by <span title={r.keeper}>{short(r.keeper)}</span> · {members(r.size)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="card stack" data-testid="roster-open">
        <h3>Open a roster</h3>
        <label className="field">
          <span>Its name</span>
          <input type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} placeholder="Early members" disabled={busy} data-testid="roster-name" />
          <div className="hint">A label for people to read. The connected wallet becomes the roster's keeper, for good.</div>
        </label>
        {session ? (
          <button type="button" className="btn primary wide" onClick={() => void open()} disabled={busy || problem !== null} data-testid="roster-create">
            <Busy busy={busy}>{busy ? 'Sending…' : 'Open a roster'}</Busy>
          </button>
        ) : (
          <button type="button" className="btn primary wide" onClick={() => setConnect(true)} data-testid="roster-connect">
            Connect a wallet to open a roster
          </button>
        )}
      </div>
      {connect && <WalletModal onClose={() => setConnect(false)} />}
    </div>
  )
}

/// One roster: who keeps it, whether the connected wallet's code is on it, and for its keeper the box that adds members.
export function RosterPage({ id }: { id: bigint }) {
  const { session } = useWallet()
  const { roster, error, reload } = useRoster(id)
  const [connect, setConnect] = useState(false)
  if (!rostersAt)
    return (
      <div className="narrow stack-l">
        <Intro />
        <NotDeployed />
      </div>
    )
  if (roster === undefined) return error ? <div className="note bad">The network did not answer: {error}</div> : <div className="empty">Reading the roster…</div>
  if (roster === null)
    return (
      <div className="card center stack" data-testid="roster-missing">
        <h2>There is no roster {id.toString()}</h2>
        <div>
          <a className="btn" href="#/rosters">
            All rosters
          </a>
        </div>
      </div>
    )
  const isKeeper = session?.address.toLowerCase() === roster.keeper.toLowerCase()
  return (
    <div className="narrow stack-l">
      <div>
        <h2 data-testid="roster-title">
          Roster {roster.id.toString()}: {roster.name}
        </h2>
        <p className="muted" data-testid="roster-facts">
          Kept by <Addr address={roster.keeper} head={10} tail={8} />
          {isKeeper ? ' (this wallet)' : ''}. It has {members(roster.size)}. The <Term word="keeper" /> adds members and can take none off; the name is a label and proves nothing.
        </p>
        <p className="small">
          <a href="#/rosters">All rosters</a>
        </p>
      </div>
      <Launches roster={roster} />
      <AmIOnIt roster={roster} onConnect={() => setConnect(true)} />
      {isKeeper && <AddMembers roster={roster} reload={reload} />}
      {connect && <WalletModal onClose={() => setConnect(false)} />}
    </div>
  )
}

/// Whether the connected wallet's own invitation code is on the roster. The code is the one the Invitations page
/// shows: made from the wallet's ticket key, with the same signature.
function AmIOnIt({ roster, onConnect }: { roster: Roster; onConnect: () => void }) {
  const { session } = useWallet()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const [found, setFound] = useState<{ code: string; on: boolean } | null>(null)
  // The answer is for one wallet and one length of the list.
  useEffect(() => setFound(null), [session?.address, roster.id, roster.size])
  const check = async () => {
    if (!session || !rostersAt) return
    setBusy(true)
    try {
      const mine = await obtainInvitation(session)
      setFound({ code: mine.code, on: await isRosterMember(publicClient, rostersAt, roster.id, mine.commitment) })
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="card stack" data-testid="roster-mine">
      <h3>Am I on it?</h3>
      <p className="muted small">
        A roster lists codes, not wallets. Your code comes from your ticket key; looking it up costs nothing and sends nothing to the chain. Your wallet may ask for a signature.
      </p>
      {!session ? (
        <button type="button" className="btn primary wide" onClick={onConnect} data-testid="roster-check-connect">
          Connect a wallet
        </button>
      ) : found === null ? (
        <button type="button" className="btn primary wide" onClick={() => void check()} disabled={busy} data-testid="roster-check">
          <Busy busy={busy}>Am I on it?</Busy>
        </button>
      ) : found.on ? (
        <div className="note good" data-testid="roster-answer">
          Yes. Your code is on this roster: in a launch bound to it, open the opening round with this wallet and take your tickets.
        </div>
      ) : (
        <div className="note stack" data-testid="roster-answer">
          <div>No. Your code is not on this roster. Send this code to the keeper:</div>
          <code className="code codeblock" data-testid="roster-my-code" style={{ wordBreak: 'break-all' }}>
            {found.code}
          </code>
          <div className="row">
            <Copy text={found.code} label="Copy the code" />
          </div>
          <FullAddress address={roster.keeper} label="The keeper is" testid="roster-keeper-address" />
          <div data-testid="roster-no-messaging">
            Shoal has no messaging. The code must reach the keeper outside this site, by whatever way you know them; the address alone does not tell you who they are.
          </div>
        </div>
      )}
    </div>
  )
}

/// The keeper's box: codes pasted as people sent them, and one button that adds them.
function AddMembers({ roster, reload }: { roster: Roster; reload: () => void }) {
  const { session } = useWallet()
  const toast = useToast()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const codes = useMemo(() => parseInvitationCodes(text), [text])
  const n = codes.commitments.length
  const room = MAX_ROSTER_MEMBERS - roster.size
  const sends = Math.ceil(n / MAX_MEMBERS_PER_CALL)
  const add = async () => {
    if (!session || !rostersAt) return
    setBusy(true)
    try {
      const hash = await addMembers({ publicClient, wallet: session.wallet, rosters: rostersAt }, roster.id, codes.commitments)
      toast({ kind: 'good', text: `${members(n)} added to roster ${roster.id}.`, hash })
      setText('')
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      reload()
      setBusy(false)
    }
  }
  return (
    <div className="card stack" data-testid="roster-add">
      <h3>Add members</h3>
      <p className="muted small">You keep this roster. Paste the codes people sent you. A member is never taken off, and the list is public.</p>
      <textarea
        rows={4}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="shoal-invite-…, one per line or separated by commas."
        spellCheck={false}
        className={codes.bad.length > 0 ? 'mono bad' : 'mono'}
        disabled={busy}
        aria-label="Invitation codes to add"
        data-testid="roster-codes"
      />
      {text.trim() !== '' && (
        <div className={codes.bad.length > 0 || n > room ? 'hint bad' : 'hint'} data-testid="roster-codes-count">
          {n} code{n === 1 ? '' : 's'} read
          {codes.repeats > 0 ? `; ${codes.repeats} repeated ${codes.repeats === 1 ? 'entry' : 'entries'} left out` : ''}
          {sends > 1 ? `; a list this long is sent in ${sends} transactions` : ''}.
          {n > room && ` A roster holds ${MAX_ROSTER_MEMBERS.toLocaleString('en-US')} members; this one has room for ${room} more.`}
        </div>
      )}
      {codes.bad.length > 0 && (
        <div className="hint bad" data-testid="roster-codes-bad">
          Not an invitation code:{' '}
          {codes.bad
            .slice(0, 5)
            .map((b) => `line ${b.line}, "${b.text}"`)
            .join('; ')}
          {codes.bad.length > 5 ? `; and ${codes.bad.length - 5} more` : ''}.
        </div>
      )}
      <button type="button" className="btn primary wide" onClick={() => void add()} disabled={busy || n === 0 || codes.bad.length > 0 || n > room} data-testid="roster-add-go">
        <Busy busy={busy}>{busy ? 'Sending…' : `Add ${members(n)}`}</Busy>
      </button>
    </div>
  )
}

type Bound = { token: `0x${string}`; symbol: string; round: bigint | null }

/// The sealed launches bound to this roster, among the tokens this Shoal's rounds are for. A launch with no round yet is not found this way.
function Launches({ roster }: { roster: Roster }) {
  const [bound, setBound] = useState<Bound[] | null>(null)
  useEffect(() => {
    let live = true
    void (async () => {
      const rounds = await readRounds(publicClient, network.shoal)
      const tokens = [...new Set(rounds.map((r) => r.token.toLowerCase()))].slice(0, 40) as `0x${string}`[]
      const found: Bound[] = []
      for (const token of tokens) {
        const sealed = await readSealedLaunch(publicClient, network.registry, token, network.shoal)
        if (!sealed || sealed.roster !== roster.id) continue
        const info = await readToken(publicClient, token)
        found.push({ token, symbol: info.symbol, round: sealed.openingRound === 0n ? null : sealed.openingRound })
      }
      if (live) setBound(found)
    })().catch(() => undefined)
    return () => {
      live = false
    }
  }, [roster.id])
  return (
    <div className="card stack" data-testid="roster-launches">
      <h3>Launches bound to this roster</h3>
      {bound === null && <p className="muted small">Reading the launches…</p>}
      {bound !== null && bound.length === 0 && (
        <p className="muted small" data-testid="roster-launches-none">
          None yet.
        </p>
      )}
      <ul className="list" hidden={!bound || bound.length === 0}>
        {(bound ?? []).map((b) => (
          <li key={b.token}>
            <a href={`#/launch/${b.token}`} className="grow">
              <b>{b.symbol}</b> <span className="mono small">{short(b.token)}</span>
            </a>
            {b.round !== null ? (
              <a href={`#/round/${b.round}`} className="small">
                Opening round {b.round.toString()}
              </a>
            ) : (
              <span className="small muted">No opening round named yet</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}
