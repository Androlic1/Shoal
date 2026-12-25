import { useEffect, useState } from 'react'
import { invitationCode, invitationIdentity, invitationSeed } from '../../../sdk/src/keys'
import { WalletModal } from '../components/Header'
import { Busy, Copy, useToast } from '../components/ui'
import { reason } from '../lib/format'
import { obtainVault, useVault } from '../lib/vault'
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
  const code = vault ? invitationCode(invitationIdentity(vault).commitment) : null

  return (
    <div className="stack-l">
      <div>
        <h2>Private invitations</h2>
        <p className="muted" style={{ maxWidth: 760, marginTop: 8 }}>
          A round can be for invited people only. Naming them by wallet address puts every invited wallet on a public list for good. A private invitation does not: you send the
          round's opener a code, the opener puts the code on the round's list, and you take tickets from any wallet with a proof that you hold one of the listed codes. The chain
          shows that an invited person paid from that wallet. It does not show which invitation it was, and the list names no wallet.
        </p>
      </div>
      <div className="grid-2">
        <div className="card stack" data-testid="invitation-card">
          <h3>Your invitation code</h3>
          <p className="muted small">
            The code comes from your ticket key, which one signature brings back. Making it costs nothing and sends nothing to the chain. It is not an address and cannot be turned
            into one.
          </p>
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
              <div className="note">
                Send this code to whoever opens the round, by any channel you like. Once it is on a round's list, open that round here with this wallet and take your tickets.
              </div>
              <details>
                <summary className="small muted">Pay from another wallet than this one</summary>
                <p className="small muted" style={{ margin: '6px 0' }}>
                  The invitation belongs to this wallet's ticket key. To use it from another wallet, paste the key below into the round's page while that other wallet is connected.
                  Whoever holds this key can use your invitation, so give it to nobody.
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
              <b>The opener</b> knows whom each code came from, because you sent it. The opener does not learn which wallet you pay from, or whether you used the invitation at all.
            </li>
            <li>
              <b>Everyone else</b> sees a list of codes, and wallets that paid with a proof of holding one of them. Nothing ties a wallet to a code.
            </li>
            <li>
              <b>An invitation serves one wallet in a round.</b> The first wallet that uses it is the only one that can use it again there, up to the round's limit for one wallet.
            </li>
            <li>
              <b>It counts invitations, not people.</b> If you hand your key to someone else, they can use the invitation in your place. Nothing on the chain can tell.
            </li>
            <li>
              <b>The same code works in every round of this contract.</b> Two openers who compare their lists can see that the same person was invited to both.
            </li>
            <li>
              <b>The wallet that pays is public,</b> as for every ticket. What stays private is which address later holds the tokens, and here also which invited person the wallet
              belongs to.
            </li>
          </ul>
        </div>
      </div>
    </div>
  )
}
