import { useState } from 'react'
import { network } from '../config'
import { reason, short } from '../lib/format'
import { download, forgetVault, importVault, newRandomVault, obtainVault, useVault } from '../lib/vault'
import { useWallet, type Found } from '../lib/wallet'
import { Addr, Busy, Modal, useToast } from './ui'

const links: [string, string][] = [
  ['#/', 'Rounds'],
  ['#/new', 'Open a round'],
  ['#/invite', 'Invitations'],
  ['#/pass', 'Backer pass'],
  ['#/disclose', 'Disclose'],
  ['#/how', 'How it works'],
]

export function Header({ route }: { route: string }) {
  const { session } = useWallet()
  const [wallets, setWallets] = useState(false)
  const [account, setAccount] = useState(false)
  const on = (href: string) => (href === '#/' ? route === '/' || route.startsWith('/round') : route.startsWith(href.slice(1)))
  const nav = (cls: string) => (
    <nav className={cls} aria-label="Main">
      {links.map(([href, text]) => (
        <a key={href} href={href} className={on(href) ? 'on' : ''}>
          {text}
        </a>
      ))}
      {network.test && network.demo && (
        <a href="#/demo" className={route.startsWith('/demo') ? 'on' : ''}>
          Live demo
        </a>
      )}
    </nav>
  )
  return (
    <>
      <header className="top">
        <div className="wrap">
          <a href="#/" className="brand">
            <img src="./favicon.svg" alt="" />
            Shoal
          </a>
          {nav('nav')}
          <div className="top-right">
            <span className={`net ${network.test ? 'test' : ''}`} title={network.test ? 'A test network: its coin has no value.' : undefined}>
              <i />
              {network.name}
            </span>
            {session ? (
              <button type="button" className="btn small" onClick={() => setAccount(true)} data-testid="account">
                {short(session.address)}
              </button>
            ) : (
              <button type="button" className="btn small primary" onClick={() => setWallets(true)} data-testid="connect">
                Connect
              </button>
            )}
          </div>
        </div>
      </header>
      {nav('nav mobile')}
      {wallets && <WalletModal onClose={() => setWallets(false)} />}
      {account && <AccountModal onClose={() => setAccount(false)} />}
    </>
  )
}

export function WalletModal({ onClose }: { onClose: () => void }) {
  const { found, demoWallets, connect, useDemo } = useWallet()
  const toast = useToast()
  const [busy, setBusy] = useState<string | null>(null)
  const pick = async (w: Found) => {
    setBusy(w.id)
    try {
      await connect(w)
      onClose()
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(null)
    }
  }
  return (
    <Modal title="Connect a wallet" onClose={onClose}>
      {found.length === 0 && <p className="muted">No wallet was found in this browser. MetaMask, Rabby, OKX Wallet and others work once they are installed.</p>}
      {found.map((w) => (
        <button key={w.id} type="button" className="choice" onClick={() => void pick(w)} disabled={busy !== null}>
          {w.icon ? <img src={w.icon} alt="" /> : <span className="dot" />}
          <span className="grow">
            {w.name}
            <small>Your own wallet, on {network.name}</small>
          </span>
          <Busy busy={busy === w.id}>{null}</Busy>
        </button>
      ))}
      {demoWallets.length > 0 && (
        <>
          <p className="label" style={{ marginTop: 18 }}>
            No wallet? Use a demo wallet
          </p>
          {demoWallets.map((d, i) => (
            <button
              key={d.address}
              type="button"
              className="choice"
              data-testid={`demo-wallet-${i}`}
              onClick={() => {
                useDemo(i)
                onClose()
              }}
            >
              <span className="dot" />
              <span className="grow">
                {d.label}
                <small className="mono">{short(d.address, 10, 8)}</small>
              </span>
            </button>
          ))}
          <p className="hint">
            Demo wallets hold test coin only. Their keys are published in this page so that anyone can try it; several people may be using one at the same time.
          </p>
        </>
      )}
    </Modal>
  )
}

function AccountModal({ onClose }: { onClose: () => void }) {
  const { session, disconnect } = useWallet()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const vault = useVault(session?.address)
  if (!session) return null
  const refresh = () => undefined

  const make = async () => {
    setBusy(true)
    try {
      await obtainVault(session)
      refresh()
    } catch (e) {
      toast({ kind: 'bad', text: reason(e) })
    } finally {
      setBusy(false)
    }
  }
  const pickFile = () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'application/json,.json'
    input.onchange = () => {
      const file = input.files?.[0]
      if (!file) return
      void file.text().then((text) => {
        try {
          importVault(session.address, text)
          toast({ kind: 'good', text: 'The ticket key was read from the file.' })
          refresh()
        } catch (e) {
          toast({ kind: 'bad', text: (e as Error).message })
        }
      })
    }
    input.click()
  }

  return (
    <Modal title="Wallet and ticket key" onClose={onClose}>
      <div className="kv">
        <div>
          <span>Wallet</span>
          <b>
            <Addr address={session.address} head={10} tail={8} />
          </b>
        </div>
        <div>
          <span>Kind</span>
          <b>{session.label}</b>
        </div>
      </div>
      <div className="card flat stack">
        <h3>Ticket key</h3>
        <p className="muted small">
          Tickets are not tied to your wallet on chain. They belong to whoever holds the ticket key, and the key is what lets you take your share to another address later.
        </p>
        {vault ? (
          <>
            <div className="note good">
              {vault.source === 'signature' ? (
                <>
                  <b>From your wallet's signature.</b> Sign the same message again on any device and you have the same key. Nothing to keep, as private as your wallet.
                </>
              ) : (
                <>
                  <b>A random key, kept in this browser.</b> Keep the file. Without it the tickets bought with this key cannot be claimed.
                </>
              )}
            </div>
            <div className="row">
              <button type="button" className="btn small" onClick={() => download(`shoal-key-${short(session.address, 6, 4)}.json`, JSON.stringify(vault, null, 2))}>
                Download the key file
              </button>
              <button
                type="button"
                className="btn small danger"
                onClick={() => {
                  if (window.confirm('Remove the ticket key from this browser? Tickets bought with a random key can then be claimed only from its file.')) {
                    forgetVault(session.address)
                    refresh()
                  }
                }}
              >
                Remove from this browser
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="row">
              <button type="button" className="btn small primary" onClick={() => void make()} disabled={busy} data-testid="vault-sign">
                <Busy busy={busy}>Make it with a signature</Busy>
              </button>
              <button
                type="button"
                className="btn small"
                onClick={() => {
                  const v = newRandomVault(session.address)
                  download(`shoal-key-${short(session.address, 6, 4)}.json`, JSON.stringify(v, null, 2))
                  refresh()
                }}
              >
                Make a random key file
              </button>
              <button type="button" className="btn small ghost" onClick={pickFile}>
                Read a key file
              </button>
            </div>
            <p className="hint">
              A signature is the easy way. A random key file does not depend on your wallet's key at all, so it stays private even if that key is ever broken; the price is that you
              must keep the file.
            </p>
          </>
        )}
      </div>
      <button
        type="button"
        className="btn wide"
        onClick={() => {
          disconnect()
          onClose()
        }}
      >
        Disconnect
      </button>
    </Modal>
  )
}
