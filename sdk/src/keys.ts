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

/// The 32-byte secret of the vault's private invitation number `n`. Its
/// public half is the invitation code a person sends to a round's opener.
/// Whoever holds the secret can use the invitation, and nothing else.
export function invitationSeed(vault: Pick<Vault, 'master'>, n = 0): Hex {
  return keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'string' }, { type: 'uint256' }], [vault.master, 'shoal.invitation', BigInt(n)]))
}

/// The key of the vault's private invitation number `n`.
export function invitationIdentity(vault: Pick<Vault, 'master'>, n = 0): Identity {
  return identityFromSeed(invitationSeed(vault, n))
}

const CODE_PREFIX = 'shoal-invite-'

/// An invitation code as a person sends it to an opener: the commitment of
/// their invitation key, with a prefix so that it cannot be mistaken for an
/// address or a key, and four check characters so that a mistyped code is
/// seen as one. It names no wallet.
export function invitationCode(commitment: bigint): string {
  const body = commitment.toString(36)
  return `${CODE_PREFIX}${body}-${codeCheck(body)}`
}

function codeCheck(body: string): string {
  return (BigInt(keccak256(toHex(`shoal.invitation-code:${body}`))) % 36n ** 4n).toString(36).padStart(4, '0')
}

function fromBase36(text: string): bigint {
  let n = 0n
  for (const ch of text) n = n * 36n + BigInt(parseInt(ch, 36))
  return n
}

/// The commitment an invitation code stands for; throws if the text is not a code.
export function parseInvitationCode(text: string): bigint {
  const m = /^shoal-invite-([0-9a-z]{1,60})-([0-9a-z]{4})$/.exec(text.trim().toLowerCase())
  if (!m || codeCheck(m[1]!) !== m[2]) throw new Error('This is not an invitation code.')
  const n = fromBase36(m[1]!)
  // A commitment is a number in the proofs' field, and never zero.
  if (n === 0n || n >= 21888242871839275222246405745257275088548364400416034343698204186575808495617n) throw new Error('This is not an invitation code.')
  return n
}

/// Reads invitation codes as people paste them: one to a line, or separated by
/// commas, semicolons or spaces. Each is given back once, as its commitment;
/// whatever is not a code is given back as it was written, with its line.
export function parseInvitationCodes(text: string): { commitments: bigint[]; bad: { line: number; text: string }[]; repeats: number } {
  const commitments: bigint[] = []
  const seen = new Set<bigint>()
  const bad: { line: number; text: string }[] = []
  let repeats = 0
  text.split('\n').forEach((row, i) => {
    for (const part of row.split(/[\s,;]+/)) {
      if (part === '') continue
      try {
        const c = parseInvitationCode(part)
        if (seen.has(c)) repeats++
        else {
          seen.add(c)
          commitments.push(c)
        }
      } catch {
        bad.push({ line: i + 1, text: part.length > 60 ? `${part.slice(0, 60)}…` : part })
      }
    }
  })
  return { commitments, bad, repeats }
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
