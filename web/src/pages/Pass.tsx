import { useEffect, useMemo, useState } from 'react'
import type { Address } from 'viem'
import { shoalAbi } from '../../../sdk/src/abi'
import { findTickets } from '../../../sdk/src/keys'
import { parsePass, passScope, proofFromJson, provePass, type Pass } from '../../../sdk/src/proof'
import { readRound, readRoundCount, readTickets } from '../../../sdk/src/round'
import { WalletModal } from '../components/Header'
import { Busy, Copy, useToast } from '../components/ui'
import { ARTIFACTS, network } from '../config'
import { publicClient } from '../lib/chain'
import { readAddress, reason } from '../lib/format'
import { download, obtainVault } from '../lib/vault'
import { useWallet } from '../lib/wallet'

type Verdict = { ok: boolean; lines: string[] }

export function PassPage() {
  return (
    <div className="stack-l">
      <div>
        <h2>Backer pass</h2>
        <p className="muted" style={{ maxWidth: 760, marginTop: 8 }}>
          A pass proves "the holder of this address backed that round" without saying which wallet paid or which address claimed. A community can let backers in with it. Each
          ticket gives one pass per label, so a pass cannot be handed around.
        </p>
      </div>
      <div className="grid-2">
        <MakePass />
        <CheckPass />
      </div>
    </div>
  )
}

function MakePass() {
  const { session } = useWallet()
  const toast = useToast()
  const [connect, setConnect] = useState(false)
  const [roundText, setRoundText] = useState('')
  const [label, setLabel] = useState('holders-chat')
  const [holderText, setHolderText] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [pass, setPass] = useState<Pass | null>(null)
  const [count, setCount] = useState<bigint | null>(null)

  useEffect(() => {
    void readRoundCount(publicClient, network.shoal).then(setCount, () => undefined)
  }, [])
  const round = /^\d{1,12}$/.test(roundText) ? BigInt(roundText) : null
  const typedHolder = readAddress(holderText)
  const holder: Address | null = typedHolder.address
  const ready = round !== null && round > 0n && label.trim().length > 0 && label.length <= 64 && holder !== null

  const make = async () => {
    if (!session || !ready || round === null || !holder) return
    try {
      setBusy('Reading the round…')
      const r = await readRound(publicClient, network.shoal, round)
      if (r.state === 'None') throw new Error(`There is no round ${round}.`)
      if (r.state === 'Open') throw new Error('The round is still selling tickets. A pass can be made once the sale has closed.')
      const tickets = await readTickets(publicClient, network.shoal, round)
      setBusy('Getting your ticket key…')
      const vault = await obtainVault(session)
      const mine = findTickets(vault, round, tickets)
      if (mine.length === 0) throw new Error("This wallet's ticket key holds no ticket in that round.")
      setBusy('Making the proof…')
      setPass(await provePass(mine[0]!.identity, tickets, { chainId: network.chainId, shoal: network.shoal, round, label: label.trim(), holder }, ARTIFACTS))
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(null)
    }
  }

  const text = pass ? JSON.stringify(pass) : ''
  return (
    <div className="card stack" data-testid="make-pass">
      <h3>Make a pass</h3>
      <div className="grid-form">
        <label className="field">
          <span>Round</span>
          <input
            type="text"
            inputMode="numeric"
            value={roundText}
            onChange={(e) => setRoundText(e.target.value)}
            placeholder={count ? `1 to ${count}` : '1'}
            data-testid="pass-round"
          />
        </label>
        <label className="field">
          <span>Label</span>
          <input type="text" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} data-testid="pass-label" />
        </label>
      </div>
      <p className="hint">The label is what the pass is for, as the community names it. One ticket makes one pass per label.</p>
      <label className="field">
        <span>Address the pass is for</span>
        <input
          type="text"
          value={holderText}
          onChange={(e) => setHolderText(e.target.value)}
          placeholder="0x…"
          spellCheck={false}
          className={typedHolder.error ? 'bad' : ''}
          data-testid="pass-holder"
        />
        {typedHolder.error && <div className="hint bad">{typedHolder.error}</div>}
        <div className="hint">Use the address you want to be known by there, not the wallet that paid. Nobody else can present this pass.</div>
      </label>
      {session ? (
        <button type="button" className="btn primary wide" onClick={() => void make()} disabled={!ready || busy !== null} data-testid="pass-make">
          <Busy busy={busy !== null}>{busy ?? 'Make the pass'}</Busy>
        </button>
      ) : (
        <button type="button" className="btn primary wide" onClick={() => setConnect(true)}>
          Connect the wallet that holds the tickets
        </button>
      )}
      {connect && <WalletModal onClose={() => setConnect(false)} />}
      {pass && (
        <div className="stack">
          <div className="note good">The pass is ready. Give this text to whoever checks it.</div>
          <textarea readOnly value={text} data-testid="pass-text" />
          <div className="row">
            <Copy text={text} label="Copy the pass" />
            <button type="button" className="btn small" onClick={() => download(`shoal-pass-round-${pass.round}.json`, text)}>
              Download
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function CheckPass() {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [verdict, setVerdict] = useState<Verdict | null>(null)
  const parsed = useMemo(() => {
    if (!text.trim()) return null
    try {
      return { pass: parsePass(text) }
    } catch (e) {
      return { error: (e as Error).message }
    }
  }, [text])

  const check = async () => {
    if (!parsed || !('pass' in parsed) || !parsed.pass) return
    const pass = parsed.pass
    setBusy(true)
    setVerdict(null)
    try {
      const lines: string[] = []
      let ok = true
      const fail = (line: string) => {
        ok = false
        lines.push(line)
      }
      if (pass.chainId !== network.chainId || pass.shoal.toLowerCase() !== network.shoal.toLowerCase()) fail('The pass is for another network or another Shoal contract.')
      const proof = proofFromJson(pass.proof)
      const round = BigInt(pass.round)
      if (proof.scope !== passScope(network.chainId, network.shoal, round, pass.label)) fail('The proof was not made for this round and label.')
      if (proof.message !== BigInt(pass.holder)) fail('The proof was not made for this address.')
      if (ok) {
        const accepted = await publicClient.readContract({ address: network.shoal, abi: shoalAbi, functionName: 'isBacker', args: [round, proof] })
        if (accepted) {
          lines.push(`The contract confirms: whoever made this holds a ticket of round ${round}.`)
          lines.push(`It is bound to ${pass.holder} and to the label "${pass.label}".`)
          lines.push(`Its number for this label is ${proof.nullifier.toString().slice(0, 12)}… Refuse a second pass with the same number.`)
        } else fail('The contract does not accept this proof.')
      }
      setVerdict({ ok, lines })
    } catch (e) {
      setVerdict({ ok: false, lines: [reason(e)] })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="card stack" data-testid="check-pass">
      <h3>Check a pass</h3>
      <p className="muted small">Paste a pass. The contract itself checks the proof; this page only asks it.</p>
      <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder='{"kind":"shoal-pass", …}' spellCheck={false} data-testid="check-text" />
      {parsed && 'error' in parsed && <div className="hint bad">{parsed.error}</div>}
      <button type="button" className="btn wide" onClick={() => void check()} disabled={busy || !parsed || !('pass' in parsed)} data-testid="check">
        <Busy busy={busy}>Check with the contract</Busy>
      </button>
      {verdict && (
        <div className={`note ${verdict.ok ? 'good' : 'bad'}`} data-testid="verdict">
          <b>{verdict.ok ? 'A valid pass.' : 'Not a valid pass.'}</b>
          {verdict.lines.map((l) => (
            <div key={l}>{l}</div>
          ))}
        </div>
      )}
    </div>
  )
}
