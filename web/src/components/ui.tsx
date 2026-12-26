import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { Round } from '../../../sdk/src/round'
import { addressUrl, txUrl } from '../lib/chain'
import { short } from '../lib/format'

// ----------------------------------------------------------------- toasts

type Toast = { id: number; kind: 'info' | 'good' | 'bad'; text: string; hash?: string }
const ToastCtx = createContext<(t: Omit<Toast, 'id'>) => void>(() => undefined)

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([])
  const push = useCallback((t: Omit<Toast, 'id'>) => {
    const id = Date.now() + Math.random()
    setItems((all) => [...all.slice(-3), { ...t, id }])
    window.setTimeout(() => setItems((all) => all.filter((x) => x.id !== id)), t.kind === 'bad' ? 9_000 : 6_000)
  }, [])
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            <div>{t.text}</div>
            {t.hash && <Tx hash={t.hash} />}
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  )
}

export function useToast() {
  return useContext(ToastCtx)
}

// ------------------------------------------------------------------ links

export function Tx({ hash, label }: { hash: string; label?: string }) {
  const url = txUrl(hash)
  const text = label ?? `Transaction ${short(hash, 10, 6)}`
  return url ? (
    <a href={url} target="_blank" rel="noreferrer" className="mono small">
      {text} ↗
    </a>
  ) : (
    <span className="mono small muted" title={hash}>
      {text}
    </span>
  )
}

export function Addr({ address, head = 6, tail = 4 }: { address: string; head?: number; tail?: number }) {
  const url = addressUrl(address)
  return url ? (
    <a href={url} target="_blank" rel="noreferrer" className="mono" title={address}>
      {short(address, head, tail)}
    </a>
  ) : (
    <span className="mono" title={address}>
      {short(address, head, tail)}
    </span>
  )
}

export function Copy({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className="btn small ghost"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true)
          window.setTimeout(() => setDone(false), 1_500)
        })
      }}
    >
      {done ? 'Copied' : label}
    </button>
  )
}

/// An address in full, for when it has to be pasted somewhere, with a button that copies it.
export function FullAddress({ address, label, testid }: { address: string; label: string; testid?: string }) {
  const url = addressUrl(address)
  return (
    <div className="full-address" data-testid={testid}>
      <span className="small muted">{label}</span>
      <code>{address}</code>
      <Copy text={address} label="Copy address" />
      {url && (
        <a href={url} target="_blank" rel="noreferrer" className="small">
          Explorer ↗
        </a>
      )}
    </div>
  )
}

// ------------------------------------------------------------------ modal

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="veil" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal stack" role="dialog" aria-modal="true" aria-label={title}>
        <div className="row between">
          <h2>{title}</h2>
          <button type="button" className="btn small ghost" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>
  )
}

// ----------------------------------------------------------------- pieces

const stateText: Record<Round['state'], string> = {
  None: 'Unknown',
  Open: 'Open',
  Ready: 'Ready to buy',
  Bought: 'Bought',
  Failed: 'Paying back',
}

export function StatePill({ state }: { state: Round['state'] }) {
  return <span className={`pill ${state === 'Ready' ? 'ready' : state.toLowerCase()}`}>{stateText[state]}</span>
}

/// A colour for a token, always the same for the same address.
function hue(address: string): number {
  let h = 0
  for (const c of address.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) % 360
  return h
}

export function TokenBadge({ symbol, name, address }: { symbol: string; name: string; address: string }) {
  const h = useMemo(() => hue(address), [address])
  return (
    <div className="token">
      <div className="glyph" style={{ background: `linear-gradient(135deg, hsl(${h} 80% 68%), hsl(${(h + 50) % 360} 80% 60%))` }}>
        {symbol.slice(0, 2).toUpperCase()}
      </div>
      <div className="grow">
        <b>{symbol}</b>
        <small>{name}</small>
      </div>
    </div>
  )
}

export function Busy({ busy, children }: { busy: boolean; children: ReactNode }) {
  return (
    <>
      {busy && <span className="spin" aria-hidden="true" />}
      {children}
    </>
  )
}
