import { useEffect, useMemo, useState } from 'react'
import type { Address } from 'viem'
import { shoalAbi } from '../../../sdk/src/abi'
import { checkDisclosure, disclose, parseDisclosure, type Disclosure, type DisclosureResult } from '../../../sdk/src/disclosure'
import { findTickets, type OwnedTicket } from '../../../sdk/src/keys'
import { spendNullifier } from '../../../sdk/src/proof'
import { readPayouts, readRound, readTickets } from '../../../sdk/src/round'
import { WalletModal } from '../components/Header'
import { Addr, Busy, Copy, useToast } from '../components/ui'
import { network } from '../config'
import { publicClient } from '../lib/chain'
import { reason } from '../lib/format'
import { download, obtainVault } from '../lib/vault'
import { useWallet } from '../lib/wallet'

const ZERO = '0x0000000000000000000000000000000000000000'

export function DisclosePage() {
  return (
    <div className="stack-l">
      <div>
        <h2>Disclose one ticket</h2>
        <p className="muted" style={{ maxWidth: 760, marginTop: 8 }}>
          Privacy that you cannot lift when you need to is a problem of its own: an accountant, an auditor or an exchange may ask where tokens came from. A disclosure opens exactly
          one ticket of yours to whoever you give it to. They see which wallet paid for it and which address its payout went to, checked against the contract. Every other ticket
          stays closed, including your own.
        </p>
      </div>
      <div className="grid-2">
        <Make />
        <Check />
      </div>
    </div>
  )
}

/// `paidTo` is where the ticket's share went, part by part; null for a part that is not claimed yet.
type Mine = OwnedTicket & { paidTo: (Address | null)[] }

function Make() {
  const { session } = useWallet()
  const toast = useToast()
  const [connect, setConnect] = useState(false)
  const [roundText, setRoundText] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [mine, setMine] = useState<Mine[] | null>(null)
  const [parts, setParts] = useState(1)
  const [payouts, setPayouts] = useState<Map<bigint, Address> | null>(null)
  const [made, setMade] = useState<Disclosure | null>(null)
  const round = /^\d{1,12}$/.test(roundText) && BigInt(roundText) > 0n ? BigInt(roundText) : null
  const address = session?.address

  useEffect(() => {
    setMine(null)
    setMade(null)
  }, [roundText, address])

  const find = async () => {
    if (!session || round === null) return
    try {
      setBusy('Reading the round…')
      const r = await readRound(publicClient, network.shoal, round)
      if (r.state === 'None') throw new Error(`There is no round ${round}.`)
      if (r.state === 'Failed')
        throw new Error(`Round ${round} failed. Its tickets are paid back to the wallets that bought them, which is public already, so there is nothing to open.`)
      const tickets = await readTickets(publicClient, network.shoal, round)
      setBusy('Getting your ticket key…')
      const vault = await obtainVault(session)
      const owned = findTickets(vault, round, tickets)
      // From the round's public events, the same request anyone would make: not one question per ticket.
      const paid = await readPayouts(publicClient, network.shoal, r)
      setPayouts(paid)
      setParts(r.parts)
      setMine(
        owned.map((t) => ({
          ...t,
          paidTo: Array.from({ length: r.parts }, (_, part) => paid.get(spendNullifier(t.identity, network.chainId, network.shoal, round, part)) ?? null),
        })),
      )
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(null)
    }
  }

  const open = async (t: Mine) => {
    if (!session || round === null) return
    try {
      setBusy('Opening the ticket…')
      const vault = await obtainVault(session)
      setMade(await disclose(publicClient, network.chainId, network.shoal, vault, round, t.n, note.trim(), payouts ?? undefined, parts))
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(null)
    }
  }

  const text = made ? JSON.stringify(made) : ''
  return (
    <div className="card stack" data-testid="make-disclosure">
      <h3>Open one of your tickets</h3>
      <div className="grid-form">
        <label>
          <span className="label">Round</span>
          <input type="text" inputMode="numeric" value={roundText} onChange={(e) => setRoundText(e.target.value.replace(/\D/g, ''))} placeholder="1" data-testid="disclose-round" />
        </label>
        <label>
          <span className="label">Who it is for (optional)</span>
          <input type="text" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="For my accountant, 2026" data-testid="disclose-note" />
        </label>
      </div>
      {!session ? (
        <button type="button" className="btn primary wide" onClick={() => setConnect(true)}>
          Connect the wallet that paid
        </button>
      ) : (
        <button type="button" className="btn wide" onClick={() => void find()} disabled={round === null || busy !== null} data-testid="disclose-find">
          <Busy busy={busy !== null}>{busy ?? 'Find my tickets in this round'}</Busy>
        </button>
      )}
      {mine && mine.length === 0 && <div className="note">This wallet's ticket key holds no ticket in that round.</div>}
      {mine && mine.length > 0 && (
        <ul className="list" data-testid="disclose-list">
          {mine.map((t) => (
            <li key={t.index}>
              <span className="grow">
                Ticket {t.index + 1}
                <span className="muted small" style={{ display: 'block' }}>
                  {t.paidTo.every((to) => to !== null)
                    ? t.paidTo.map((to, part) => (
                        <span key={part} style={{ display: 'block' }}>
                          {t.paidTo.length > 1 ? `part ${part + 1} claimed to ` : 'claimed to '}
                          <Addr address={to!} />
                        </span>
                      ))
                    : t.paidTo.length > 1
                      ? `${t.paidTo.filter((to) => to !== null).length} of ${t.paidTo.length} parts claimed, so it cannot be opened yet: its secret would give the rest away`
                      : 'not claimed yet, so it cannot be opened: its secret would give the share away'}
                </span>
              </span>
              <button
                type="button"
                className="btn small"
                onClick={() => void open(t)}
                disabled={t.paidTo.some((to) => to === null) || busy !== null}
                data-testid={`disclose-open-${t.index}`}
              >
                Open
              </button>
            </li>
          ))}
        </ul>
      )}
      {made && (
        <>
          <textarea readOnly value={text} data-testid="disclosure-text" />
          <div className="row">
            <Copy text={text} label="Copy" />
            <button type="button" className="btn small" onClick={() => download(`shoal-disclosure-round-${made.round}.json`, text)}>
              Download
            </button>
          </div>
          <div className="note warn">
            Give this only to the person who needs it. It links one paying wallet to one receiving address for good, and its reader could make backer passes from this ticket.
          </div>
        </>
      )}
      {connect && <WalletModal onClose={() => setConnect(false)} />}
    </div>
  )
}

function Check() {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: true; r: DisclosureResult; note: string } | { ok: false; error: string } | null>(null)
  const parsed = useMemo(() => {
    if (!text.trim()) return null
    try {
      return { d: parseDisclosure(text) }
    } catch (e) {
      return { error: (e as Error).message }
    }
  }, [text])

  const check = async () => {
    if (!parsed || !('d' in parsed) || !parsed.d) return
    setBusy(true)
    setResult(null)
    try {
      setResult({ ok: true, r: await checkDisclosure(publicClient, network.chainId, network.shoal, parsed.d), note: parsed.d.note })
    } catch (e) {
      setResult({ ok: false, error: reason(e) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card stack" data-testid="check-disclosure">
      <h3>Check a disclosure</h3>
      <p className="muted small">Paste a disclosure. Everything shown below is read from the contract; the disclosure only says which ticket to look at.</p>
      <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder='{"kind":"shoal-disclosure", …}' spellCheck={false} data-testid="disclosure-check-text" />
      {parsed && 'error' in parsed && <div className="hint bad">{parsed.error}</div>}
      <button type="button" className="btn wide" onClick={() => void check()} disabled={busy || !parsed || !('d' in parsed)} data-testid="disclosure-check">
        <Busy busy={busy}>Check with the contract</Busy>
      </button>
      {result && !result.ok && (
        <div className="note bad" data-testid="disclosure-verdict">
          <b>Not a valid disclosure.</b>
          <div>{result.error}</div>
        </div>
      )}
      {result && result.ok && (
        <div className="note good stack" data-testid="disclosure-verdict">
          <b>Confirmed by the contract.</b>
          <div>
            Ticket {result.r.index + 1} of round {result.r.round.toString()} was paid for by <Addr address={result.r.payer} />.
          </div>
          {result.r.parts.length > 1 ? (
            <div data-testid="disclosure-parts">
              Its share of the tokens was paid in {result.r.parts.length} parts, which went to:
              {result.r.parts.map((to, part) => (
                <span key={part} style={{ display: 'block' }}>
                  part {part + 1}: <Addr address={to} />
                </span>
              ))}
            </div>
          ) : (
            <div>
              Its share of the tokens went to <Addr address={result.r.paidTo} />.
            </div>
          )}
          {result.note && <div className="muted small">Note from the holder, not verified: {result.note}</div>}
          <div className="muted small">This says nothing about any other ticket.</div>
        </div>
      )}
    </div>
  )
}
