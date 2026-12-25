import { Group } from '@semaphore-protocol/group'
import type { Identity } from '@semaphore-protocol/identity'
import { generateProof, verifyProof } from '@semaphore-protocol/proof'
import { poseidon2 } from 'poseidon-lite/poseidon2'
import { encodeAbiParameters, keccak256, zeroAddress, type Address } from 'viem'
import { ACTION_CLAIM, EMPTY_LEAF, MAX_DEPTH } from './constants.js'

/// A proof in the shape the contract takes.
export type Proof = {
  merkleTreeDepth: bigint
  merkleTreeRoot: bigint
  nullifier: bigint
  message: bigint
  scope: bigint
  points: readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint]
}

/// Where the proving files are: a folder path in node, a base URL in a browser.
export type Artifacts = { base: string }

export function groupOf(tickets: readonly bigint[]): Group {
  return new Group([EMPTY_LEAF, ...tickets])
}

/// Same value as the contract's spendScope(id, part). Every part of a round's
/// shares has a scope of its own, so the marks of two parts of one ticket have
/// nothing in common.
export function spendScope(chainId: number, shoal: Address, round: bigint, part = 0): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint8' }],
        ['shoal.spend', BigInt(chainId), shoal, round, part],
      ),
    ),
  )
}

/// Same value as the contract's invitationScope(id).
export function invitationScope(chainId: number, shoal: Address, round: bigint): bigint {
  return BigInt(
    keccak256(encodeAbiParameters([{ type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }], ['shoal.invitation', BigInt(chainId), shoal, round])),
  )
}

/// Same value as the contract's invitationMessage(wallet, commitments).
export function invitationMessage(wallet: Address, commitments: readonly bigint[]): bigint {
  return BigInt(keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256[]' }], [wallet, commitments])))
}

/// Same value as the contract's messageFor(action, to, relayer, fee, gift).
export function messageFor(action: number, to: Address, relayer: Address, fee: bigint, gift = 0n): bigint {
  return BigInt(
    keccak256(encodeAbiParameters([{ type: 'uint8' }, { type: 'address' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint256' }], [action, to, relayer, fee, gift])),
  )
}

/// The scope of a backer pass: a text an application picks, tied to the round's
/// contract and chain so that a pass made for one place is no pass elsewhere.
export function passScope(chainId: number, shoal: Address, round: bigint, label: string): bigint {
  return BigInt(
    keccak256(
      encodeAbiParameters(
        [{ type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'string' }],
        ['shoal.pass', BigInt(chainId), shoal, round, label],
      ),
    ),
  )
}

async function prove(
  identity: Identity,
  tickets: readonly bigint[],
  message: bigint,
  scope: bigint,
  artifacts: Artifacts,
  missing = 'This key holds no ticket in the round.',
): Promise<Proof> {
  const group = groupOf(tickets)
  if (group.indexOf(identity.commitment) < 0) throw new Error(missing)
  const depth = Math.max(group.depth, 1)
  if (depth > MAX_DEPTH) throw new Error(`A tree of depth ${depth} is deeper than the bundled proving files.`)
  const base = artifacts.base.replace(/\/$/, '')
  const p = await generateProof(identity, group, message, scope, depth, {
    wasm: `${base}/semaphore-${depth}.wasm`,
    zkey: `${base}/semaphore-${depth}.zkey`,
  })
  return {
    merkleTreeDepth: BigInt(p.merkleTreeDepth),
    merkleTreeRoot: BigInt(p.merkleTreeRoot),
    nullifier: BigInt(p.nullifier),
    message: BigInt(p.message),
    scope: BigInt(p.scope),
    points: p.points.map((x) => BigInt(x)) as unknown as Proof['points'],
  }
}

export type SpendRequest = {
  chainId: number
  shoal: Address
  round: bigint
  action: typeof ACTION_CLAIM
  /// Which part of the share, counted from 0; the first if left out.
  part?: number
  to: Address
  relayer?: Address
  fee?: bigint
  /// Native coin the sender of a claim adds for `to`.
  gift?: bigint
}

/// A proof that claims one part of one ticket's share. A round that releases
/// shares in one part has only part 0. A failed round pays tickets back to
/// the wallet that bought them and needs no proof.
export async function proveSpend(identity: Identity, tickets: readonly bigint[], req: SpendRequest, artifacts: Artifacts): Promise<Proof> {
  const relayer = req.relayer ?? zeroAddress
  const fee = req.fee ?? 0n
  const gift = req.gift ?? 0n
  if (relayer === zeroAddress && fee !== 0n) throw new Error('A fee needs a relayer.')
  if (req.action !== ACTION_CLAIM) throw new Error('A proof spends a ticket only as a claim.')
  return prove(identity, tickets, messageFor(req.action, req.to, relayer, fee, gift), spendScope(req.chainId, req.shoal, req.round, req.part ?? 0), artifacts)
}

/// A proof that the holder of `identity` has one of a round's private
/// invitations, for a purchase of `commitments` by `wallet`. It is of no use
/// to another wallet or for other tickets. `invitations` is the round's
/// published list, as `readInvitations` gives it.
export async function proveInvitation(
  identity: Identity,
  invitations: readonly bigint[],
  where: { chainId: number; shoal: Address; round: bigint; wallet: Address; commitments: readonly bigint[] },
  artifacts: Artifacts,
): Promise<Proof> {
  return prove(
    identity,
    invitations,
    invitationMessage(where.wallet, where.commitments),
    invitationScope(where.chainId, where.shoal, where.round),
    artifacts,
    "This invitation is not among the round's invitations.",
  )
}

/// The mark an invitation shows when it is used in a round, computed without
/// making a proof. Only the invitation's holder can compute it.
export function invitationNullifier(identity: Identity, chainId: number, shoal: Address, round: bigint): bigint {
  return poseidon2([toField(invitationScope(chainId, shoal, round)), identity.secretScalar])
}

/// A backer pass: proof of holding a ticket of the round, good once per label.
/// `holder` is bound into the proof so that nobody else can present the pass.
export type Pass = {
  kind: 'shoal-pass'
  version: 1
  chainId: number
  shoal: Address
  round: string
  label: string
  holder: Address
  proof: { [K in keyof Proof]: K extends 'points' ? string[] : string }
}

export async function provePass(
  identity: Identity,
  tickets: readonly bigint[],
  where: { chainId: number; shoal: Address; round: bigint; label: string; holder: Address },
  artifacts: Artifacts,
): Promise<Pass> {
  const scope = passScope(where.chainId, where.shoal, where.round, where.label)
  const p = await prove(identity, tickets, BigInt(where.holder), scope, artifacts)
  return {
    kind: 'shoal-pass',
    version: 1,
    chainId: where.chainId,
    shoal: where.shoal,
    round: where.round.toString(),
    label: where.label,
    holder: where.holder,
    proof: proofToJson(p),
  }
}

export function proofToJson(p: Proof): Pass['proof'] {
  return {
    merkleTreeDepth: p.merkleTreeDepth.toString(),
    merkleTreeRoot: p.merkleTreeRoot.toString(),
    nullifier: p.nullifier.toString(),
    message: p.message.toString(),
    scope: p.scope.toString(),
    points: p.points.map((x) => x.toString()),
  }
}

export function proofFromJson(j: Pass['proof']): Proof {
  const n = (v: unknown, name: string): bigint => {
    if (typeof v !== 'string' || !/^\d{1,80}$/.test(v)) throw new Error(`Bad proof field: ${name}`)
    return BigInt(v)
  }
  if (!j || !Array.isArray(j.points) || j.points.length !== 8) throw new Error('Bad proof field: points')
  return {
    merkleTreeDepth: n(j.merkleTreeDepth, 'merkleTreeDepth'),
    merkleTreeRoot: n(j.merkleTreeRoot, 'merkleTreeRoot'),
    nullifier: n(j.nullifier, 'nullifier'),
    message: n(j.message, 'message'),
    scope: n(j.scope, 'scope'),
    points: j.points.map((x, i) => n(x, `points[${i}]`)) as unknown as Proof['points'],
  }
}

export function parsePass(text: string): Pass {
  let o: Partial<Pass>
  try {
    o = JSON.parse(text)
  } catch {
    throw new Error('This is not a Shoal pass.')
  }
  if (
    o?.kind !== 'shoal-pass' ||
    o.version !== 1 ||
    typeof o.chainId !== 'number' ||
    typeof o.shoal !== 'string' ||
    typeof o.round !== 'string' ||
    !/^\d{1,30}$/.test(o.round) ||
    typeof o.label !== 'string' ||
    typeof o.holder !== 'string' ||
    !/^0x[0-9a-fA-F]{40}$/.test(o.holder) ||
    !/^0x[0-9a-fA-F]{40}$/.test(o.shoal)
  ) {
    throw new Error('This is not a Shoal pass.')
  }
  proofFromJson(o.proof as Pass['proof'])
  return o as Pass
}

/// Checks a proof off-chain against the bundled verification key.
export async function verifyOffchain(p: Proof): Promise<boolean> {
  return verifyProof({
    merkleTreeDepth: Number(p.merkleTreeDepth),
    merkleTreeRoot: p.merkleTreeRoot.toString(),
    nullifier: p.nullifier.toString(),
    message: p.message.toString(),
    scope: p.scope.toString(),
    points: p.points.map((x) => x.toString()) as never,
  })
}

/// Semaphore's reduction of a message or scope into the proof's field.
function toField(value: bigint): bigint {
  return BigInt(keccak256(encodeAbiParameters([{ type: 'uint256' }], [value]))) >> 8n
}

/// The nullifier the claim of a ticket's part will show, computed without
/// making a proof. Only the ticket's owner can compute it, so only the owner
/// can tell from the chain whether a part was claimed, and that two claims
/// were parts of one ticket.
export function spendNullifier(identity: Identity, chainId: number, shoal: Address, round: bigint, part = 0): bigint {
  return poseidon2([toField(spendScope(chainId, shoal, round, part)), identity.secretScalar])
}
