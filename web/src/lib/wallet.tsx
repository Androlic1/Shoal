import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createWalletClient, custom, fallback, http, numberToHex, type Address, type EIP1193Provider, type Hex, type WalletClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { network } from '../config'
import { chain } from './chain'

export type Session = {
  address: Address
  kind: 'injected' | 'demo'
  label: string
  wallet: WalletClient
}

export type Found = { id: string; name: string; icon?: string; provider: EIP1193Provider }

type WalletState = {
  session: Session | null
  found: Found[]
  demoWallets: { address: Address; label: string }[]
  connect: (wallet: Found) => Promise<void>
  useDemo: (index: number) => void
  disconnect: () => void
}

const Ctx = createContext<WalletState | null>(null)

const demoAccounts = (network.demo?.wallets ?? []).map((key, i) => ({ key, account: privateKeyToAccount(key), label: `Demo wallet ${i + 1}` }))

export function demoWallet(key: Hex): WalletClient {
  return createWalletClient({ account: privateKeyToAccount(key), chain, transport: fallback(network.rpc.map((u) => http(u, { timeout: 15_000 }))) })
}

async function switchChain(provider: EIP1193Provider): Promise<void> {
  const id = numberToHex(network.chainId)
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: id }] })
  } catch (e) {
    const code = (e as { code?: number }).code
    if (code !== 4902 && code !== -32603) throw e
    await provider.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: id,
          chainName: network.name,
          nativeCurrency: { name: network.currency, symbol: network.currency, decimals: 18 },
          rpcUrls: network.rpc,
          blockExplorerUrls: network.explorer ? [network.explorer] : undefined,
        },
      ],
    })
  }
}

export function WalletProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null)
  const [found, setFound] = useState<Found[]>([])
  const active = useRef<Found | null>(null)

  // Wallets announce themselves (EIP-6963); an older wallet is found on window.ethereum.
  useEffect(() => {
    const seen = new Map<string, Found>()
    const onAnnounce = (event: Event) => {
      const d = (event as CustomEvent).detail as { info?: { uuid: string; name: string; icon?: string }; provider?: EIP1193Provider } | undefined
      if (!d?.info || !d.provider) return
      seen.set(d.info.uuid, { id: d.info.uuid, name: d.info.name, icon: d.info.icon, provider: d.provider })
      setFound([...seen.values()])
    }
    window.addEventListener('eip6963:announceProvider', onAnnounce)
    window.dispatchEvent(new Event('eip6963:requestProvider'))
    const timer = window.setTimeout(() => {
      const legacy = (window as unknown as { ethereum?: EIP1193Provider }).ethereum
      if (seen.size === 0 && legacy) {
        seen.set('legacy', { id: 'legacy', name: 'Browser wallet', provider: legacy })
        setFound([...seen.values()])
      }
    }, 400)
    return () => {
      window.removeEventListener('eip6963:announceProvider', onAnnounce)
      window.clearTimeout(timer)
    }
  }, [])

  const disconnect = useCallback(() => {
    active.current = null
    setSession(null)
  }, [])

  const open = useCallback((w: Found, address: Address) => {
    setSession({
      address,
      kind: 'injected',
      label: w.name,
      wallet: createWalletClient({ account: address, chain, transport: custom(w.provider) }),
    })
  }, [])

  const connect = useCallback(
    async (w: Found) => {
      const accounts = (await w.provider.request({ method: 'eth_requestAccounts' })) as Address[]
      if (!accounts[0]) throw new Error('The wallet shared no account.')
      await switchChain(w.provider)
      active.current = w
      open(w, accounts[0])
    },
    [open],
  )

  // Follow the wallet when its owner changes account or network there.
  useEffect(() => {
    const w = active.current
    if (!w || session?.kind !== 'injected') return
    const onAccounts = (accounts: Address[]) => (accounts[0] ? open(w, accounts[0]) : disconnect())
    const onChain = (id: string) => {
      if (Number(id) !== network.chainId) disconnect()
    }
    const p = w.provider as EIP1193Provider & { on?: (e: string, f: (...a: never[]) => void) => void; removeListener?: (e: string, f: (...a: never[]) => void) => void }
    p.on?.('accountsChanged', onAccounts as never)
    p.on?.('chainChanged', onChain as never)
    return () => {
      p.removeListener?.('accountsChanged', onAccounts as never)
      p.removeListener?.('chainChanged', onChain as never)
    }
  }, [session, open, disconnect])

  const useDemo = useCallback((index: number) => {
    const d = demoAccounts[index]
    if (!d) return
    active.current = null
    setSession({ address: d.account.address, kind: 'demo', label: d.label, wallet: demoWallet(d.key) })
  }, [])

  const value = useMemo<WalletState>(
    () => ({ session, found, demoWallets: demoAccounts.map((d) => ({ address: d.account.address, label: d.label })), connect, useDemo, disconnect }),
    [session, found, connect, useDemo, disconnect],
  )
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useWallet(): WalletState {
  const v = useContext(Ctx)
  if (!v) throw new Error('useWallet outside WalletProvider')
  return v
}
