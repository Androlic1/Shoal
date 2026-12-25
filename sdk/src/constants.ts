import { keccak256, toHex } from 'viem'

/// The first leaf of every round's tree. Nobody knows an identity behind it.
export const EMPTY_LEAF = BigInt(keccak256(toHex('shoal.empty-leaf'))) >> 8n

/// The action a claim proof signs. See `messageFor`.
export const ACTION_CLAIM = 1

/// A relayer may be paid at most this part of what a ticket pays out.
export const MAX_FEE_BPS = 1_000n
/// Seconds after the sale closes in which only a round's runner may make the buy.
export const RUNNER_TIME = 300

export const MAX_TICKETS = 4_095
export const MAX_TICKETS_PER_CALL = 32
/// One call names at most this many invited wallets.
export const MAX_INVITES_PER_CALL = 300
/// The longest a round may keep its shares back after the buy, in seconds.
export const MAX_CLAIM_DELAY = 30 * 86_400

export const STATES = ['None', 'Open', 'Ready', 'Bought', 'Failed'] as const
export type StateName = (typeof STATES)[number]

/// Tree depths the bundled proving files cover.
export const MAX_DEPTH = 12
