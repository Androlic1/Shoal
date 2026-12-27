import { useMemo, useSyncExternalStore } from 'react'
import type { Address, Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { invitationCode, invitationIdentity, parseVault, randomVault, vaultFromSignature, vaultMessage, type Vault } from '../../../sdk/src/keys'
import { network } from '../config'
import type { Session } from './wallet'

const vaultKey = (address: string) => `shoal.vault.${network.chainId}.${network.shoal.toLowerCase()}.${address.toLowerCase()}`

export function loadVault(address: Address): Vault | null {
  try {
    const text = localStorage.getItem(vaultKey(address))
    if (!text) return null
    const v = parseVault(text)
    return v.chainId === network.chainId && v.shoal.toLowerCase() === network.shoal.toLowerCase() ? v : null
  } catch {
    return null
  }
}

// Every part of the page that shows the ticket key hears when it changes.
const listeners = new Set<() => void>()
let version = 0
function changed(): void {
  version++
  listeners.forEach((f) => f())
}

export function saveVault(address: Address, vault: Vault): void {
  localStorage.setItem(vaultKey(address), JSON.stringify(vault))
  changed()
}

export function forgetVault(address: Address): void {
  localStorage.removeItem(vaultKey(address))
  changed()
}

/// The stored ticket key of an address, kept up to date.
export function useVault(address: Address | undefined): Vault | null {
  const v = useSyncExternalStore(
    (f) => {
      listeners.add(f)
      return () => listeners.delete(f)
    },
    () => version,
  )
  return useMemo(() => (address ? loadVault(address) : null), [address, v])
}

/// The session's vault: the stored one, or a new one from a wallet signature.
export async function obtainVault(session: Session): Promise<Vault> {
  const stored = loadVault(session.address)
  if (stored) return stored
  const signature = await session.wallet.signMessage({ account: session.wallet.account!, message: vaultMessage(network.chainId, network.shoal) })
  const vault = vaultFromSignature(signature, network.chainId, network.shoal)
  saveVault(session.address, vault)
  return vault
}

/// The private invitation a ticket key stands for: the commitment a list carries, and the code a person sends for it.
export function invitationOf(vault: Vault): { commitment: bigint; code: string } {
  const commitment = invitationIdentity(vault).commitment
  return { commitment, code: invitationCode(commitment) }
}

/// The session's own invitation, from its ticket key: the stored one, or a new one from a wallet signature.
export async function obtainInvitation(session: Session): Promise<{ commitment: bigint; code: string }> {
  return invitationOf(await obtainVault(session))
}

export function newRandomVault(address: Address): Vault {
  const vault = randomVault(network.chainId, network.shoal)
  saveVault(address, vault)
  return vault
}

/// Reads a key file. It must be for this contract on this network.
export function importVault(address: Address, text: string): Vault {
  const vault = parseVault(text)
  if (vault.chainId !== network.chainId || vault.shoal.toLowerCase() !== network.shoal.toLowerCase()) {
    throw new Error('This key file is for another network or another Shoal contract.')
  }
  saveVault(address, vault)
  return vault
}

export function download(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000)
}

/// Wallets made in this browser to receive claims. Their keys stay in this
/// browser's storage until the owner removes them.
export type Fresh = { address: Address; key: Hex; made: number }
const freshKey = `shoal.fresh.${network.chainId}`

export function listFresh(): Fresh[] {
  try {
    const v = JSON.parse(localStorage.getItem(freshKey) ?? '[]') as Fresh[]
    return Array.isArray(v) ? v.filter((f) => /^0x[0-9a-fA-F]{40}$/.test(f?.address) && /^0x[0-9a-fA-F]{64}$/.test(f?.key)) : []
  } catch {
    return []
  }
}

export function makeFresh(): Fresh {
  const key = generatePrivateKey()
  const fresh = { address: privateKeyToAccount(key).address, key, made: Date.now() }
  localStorage.setItem(freshKey, JSON.stringify([...listFresh(), fresh]))
  return fresh
}

export function removeFresh(address: Address): void {
  localStorage.setItem(freshKey, JSON.stringify(listFresh().filter((f) => f.address.toLowerCase() !== address.toLowerCase())))
}
