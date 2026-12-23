import { Identity } from '@semaphore-protocol/identity'
import { encodeAbiParameters, hexToBytes, isHex, keccak256, toHex, type Address, type Hex } from 'viem'

/// A vault is one 32-byte secret. Every ticket key is derived from it, so one
/// vault is all a person keeps. It comes from a wallet signature, or from
/// random bytes kept in a file.
export type Vault = {
  kind: 'shoal-vault'
  version: 1
  chainId: number
  shoal: Address
  source: 'signature' | 'random'
  master: Hex
}

/// The text a wallet signs to derive a vault. Whoever holds this signature can
/// spend the tickets, so the text says where it may be signed.
export function vaultMessage(chainId: number, shoal: Address): string {
  return [
    'Shoal ticket key',
    '',
    'This signature is the key to your Shoal tickets.',
    'Sign it only on a Shoal site you trust. Never share it.',
    '',
    `Chain: ${chainId}`,
    `Contract: ${shoal.toLowerCase()}`,
  ].join('\n')
}

export function vaultFromSignature(signature: Hex, chainId: number, shoal: Address): Vault {
  if (!isHex(signature) || signature.length < 132) throw new Error('not a signature')
  return { kind: 'shoal-vault', version: 1, chainId, shoal, source: 'signature', master: keccak256(signature) }
}

export function randomVault(chainId: number, shoal: Address): Vault {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return { kind: 'shoal-vault', version: 1, chainId, shoal, source: 'random', master: toHex(bytes) }
}

export function parseVault(text: string): Vault {
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    throw new Error('This is not a Shoal key file.')
  }
  const o = v as Partial<Vault>
  if (
    o?.kind !== 'shoal-vault' ||
    o.version !== 1 ||
    typeof o.chainId !== 'number' ||
    typeof o.shoal !== 'string' ||
    !isHex(o.master) ||
    o.master.length !== 66 ||
    (o.source !== 'signature' && o.source !== 'random')
  ) {
    throw new Error('This is not a Shoal key file.')
  }
  return o as Vault
}

/// The 32-byte secret of the vault's ticket number `n` in a round. Whoever
/// holds it holds that one ticket, and learns nothing about any other.
export function ticketSeed(vault: Pick<Vault, 'master'>, round: bigint, n: number): Hex {
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'string' }, { type: 'uint256' }, { type: 'uint256' }], [vault.master, 'shoal.ticket', round, BigInt(n)]))
}

/// The key that a ticket secret stands for.
export function identityFromSeed(seed: Hex): Identity {
  return new Identity(hexToBytes(seed))
}

/// The key of the vault's ticket number `n` in a round. Ticket numbers start
/// at 0 and count the vault's own tickets in that round.
export function ticketIdentity(vault: Pick<Vault, 'master'>, round: bigint, n: number): Identity {
  return identityFromSeed(ticketSeed(vault, round, n))
}

export type OwnedTicket = { n: number; index: number; identity: Identity }

/// The vault's tickets among a round's tickets. Stops after `gap` ticket
/// numbers in a row that are not in the round.
export function findTickets(vault: Pick<Vault, 'master'>, round: bigint, tickets: readonly bigint[], gap = 4): OwnedTicket[] {
  const position = new Map<bigint, number>()
  tickets.forEach((c, i) => position.set(c, i))
  const mine: OwnedTicket[] = []
  let misses = 0
  for (let n = 0; misses < gap && n < tickets.length + gap; n++) {
    const identity = ticketIdentity(vault, round, n)
    const index = position.get(identity.commitment)
    if (index === undefined) misses++
    else {
      misses = 0
      mine.push({ n, index, identity })
    }
  }
  return mine
}

/// Commitments for the vault's next `count` tickets in a round.
export function nextCommitments(vault: Pick<Vault, 'master'>, round: bigint, tickets: readonly bigint[], count: number): bigint[] {
  const owned = findTickets(vault, round, tickets)
  const start = owned.length === 0 ? 0 : owned[owned.length - 1]!.n + 1
  return Array.from({ length: count }, (_, i) => ticketIdentity(vault, round, start + i).commitment)
}
