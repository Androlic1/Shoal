import { keccak256, toHex } from 'viem'

/// The first leaf of every round's tree. Nobody knows an identity behind it.
export const EMPTY_LEAF = BigInt(keccak256(toHex('shoal.empty-leaf'))) >> 8n

export const ACTION_CLAIM = 1
export const ACTION_REFUND = 2

/// A relayer may be paid at most this part of what a ticket pays out.
export const MAX_FEE_BPS = 1_000n
/// Seconds after the sale closes in which only a round's runner may make the buy.
export const RUNNER_TIME = 300

export const MAX_TICKETS = 4_095
export const MAX_TICKETS_PER_CALL = 32

export const STATES = ['None', 'Open', 'Ready', 'Bought', 'Failed'] as const
export type StateName = (typeof STATES)[number]

/// Tree depths the bundled proving files cover.
export const MAX_DEPTH = 12
