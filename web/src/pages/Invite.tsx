import { useEffect, useState } from 'react'
import { invitationSeed } from '../../../sdk/src/keys'
import { WalletModal } from '../components/Header'
import { Busy, Copy, useToast } from '../components/ui'
import { network } from '../config'
import { reason } from '../lib/format'
import { invitationOf, obtainVault, useVault } from '../lib/vault'
import { useWallet } from '../lib/wallet'

/// A private invitation, from the invited person's side: the code they send
/// to a round's opener. The opener's side is on the new-round form and on the
/// round's page.
export function InvitePage() {
  const { session } = useWallet()
  const toast = useToast()
  const vault = useVault(session?.address)
  const [connect, setConnect] = useState(false)
  const [busy, setBusy] = useState(false)
  const [showKey, setShowKey] = useState(false)
  useEffect(() => setShowKey(false), [session?.address])
  const code = vault ? invitationOf(vault).code : null

  return (
    <div className="stack-l">
      <div>
        <h2>Private invitations</h2>
        <p className="muted" style={{ maxWidth: 760, marginTop: 8 }}>
          Naming invited wallets by address puts them on a public list for good. A private invitation does not: you send the round's opener a code, and take tickets from any wallet
          with a proof that you hold one of the listed codes.
        </p>
      </div>
      <div className="grid-2">
        <div className="card stack" data-testid="invitation-card">
          <h3>Your invitation code</h3>
          <p className="muted small">The code comes from your ticket key. Making it costs nothing and sends nothing to the chain.</p>
          {!session ? (
            <button type="button" className="btn primary wide" onClick={() => setConnect(true)} data-testid="invitation-connect">
              Connect a wallet
            </button>
          ) : !code ? (
            <button
              type="button"
              className="btn primary wide"
              disabled={busy}
              data-testid="invitation-get"
              onClick={() => {
                setBusy(true)
                obtainVault(session)
                  .catch((e) => toast({ kind: 'bad', text: reason(e) }))
                  .finally(() => setBusy(false))
              }}
            >
              <Busy busy={busy}>Get my invitation code</Busy>
            </button>
          ) : (
            <>
              <code className="code codeblock" data-testid="my-invitation-code" style={{ wordBreak: 'break-all' }}>
                {code}
              </code>
              <div className="row">
                <Copy text={code} label="Copy the code" />
              </div>
              <div className="note">Send this code to whoever opens the round. Once it is on the round's list, open that round with this wallet and take your tickets.</div>
              <details>
                <summary className="small muted">Pay from another wallet than this one</summary>
                <p className="small muted" style={{ margin: '6px 0' }}>
                  Paste the key below into the round's page while the other wallet is connected. Whoever holds this key can use your invitation, so give it to nobody.
                </p>
                <div className="row">
                  <button type="button" className="btn small" onClick={() => setShowKey((s) => !s)} data-testid="invitation-key-show">
                    {showKey ? 'Hide the key' : 'Show the key'}
                  </button>
                  {showKey && vault && <Copy text={invitationSeed(vault)} label="Copy the key" />}
                </div>
                {showKey && vault && (
                  <code className="code codeblock" data-testid="my-invitation-key" style={{ wordBreak: 'break-all' }}>
                    {invitationSeed(vault)}
                  </code>
                )}
              </details>
            </>
          )}
          {connect && <WalletModal onClose={() => setConnect(false)} />}
        </div>
        <div className="card stack">
          <h3>What each side learns</h3>
          <ul className="small" style={{ margin: 0, paddingLeft: 18, lineHeight: 1.6 }}>
            <li>
              <b>The opener</b> knows whom each code came from, and not which wallet you pay from.
            </li>
            <li>
              <b>Everyone else</b> sees the codes and the wallets that paid. Nothing ties a wallet to a code.
            </li>
            <li>
              <b>An invitation serves one wallet in a round,</b> up to the round's limit for one wallet.
            </li>
            <li>
              <b>It counts invitations, not people.</b> Whoever holds your key can use the invitation in your place.
            </li>
            <li>
              <b>The same code works in every round.</b> Two openers who compare lists can see they invited the same person.
            </li>
            {network.rosters && (
              <li>
                <b>The same code puts you on a roster.</b> Send it to a <a href="#/rosters">roster's</a> keeper, and you can take tickets in the launches bound to it.
              </li>
            )}
            <li>
              <b>The wallet that pays is public,</b> as for every ticket. Which address later holds the tokens is not.
            </li>
          </ul>
        </div>
      </div>
    </div>
  )
}
