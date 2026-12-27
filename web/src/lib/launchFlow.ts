/// The order of a sealed launch's three transactions, apart from the page and
/// the chain: what is left to send, and sending it one after the other. The
/// functions that talk to a wallet are handed in, so that this can be tested
/// without one.

export type Address = `0x${string}`

export type StepName = 'create' | 'round' | 'name'
export const STEPS: readonly StepName[] = ['create', 'round', 'name']

/// How far a launch has come, as the chain says: its token once created, the
/// round that can still be named once opened, and whether it is named.
export type Progress = { token: Address | null; round: bigint | null; named: boolean }

/// The transactions sent so far, by step.
export type Sent = { create?: string; round?: string; name?: string }

/// The steps still to send, in order.
export function stepsLeft(p: Progress): StepName[] {
  if (p.named) return []
  if (!p.token) return ['create', 'round', 'name']
  if (p.round === null) return ['round', 'name']
  return ['name']
}

/// What sends each step. Each returns once its transaction is in a block.
export type Senders = {
  create: () => Promise<{ hash: string; token: Address }>
  round: (token: Address) => Promise<{ hash: string; id: bigint }>
  name: (token: Address, round: bigint) => Promise<string>
}

export type Outcome = Progress & {
  sent: Sent
  /// The step that did not go through, and why; absent when every step left was sent.
  failed?: StepName
  error?: unknown
}

/// Sends the steps that are left, in order, and stops at the first that
/// fails: a declined signature or a refused transaction. What was sent before
/// it stays sent, and the outcome says where the launch stands. `on` hears
/// each step as it starts and as it is done.
export async function runLaunch(from: Progress, send: Senders, on?: (step: StepName, state: 'start' | 'done', hash?: string) => void): Promise<Outcome> {
  const at: Progress = { ...from }
  const sent: Sent = {}
  for (const step of stepsLeft(from)) {
    on?.(step, 'start')
    try {
      if (step === 'create') {
        const made = await send.create()
        at.token = made.token
        sent.create = made.hash
      } else if (step === 'round') {
        const made = await send.round(at.token!)
        at.round = made.id
        sent.round = made.hash
      } else {
        sent.name = await send.name(at.token!, at.round!)
        at.named = true
      }
    } catch (error) {
      return { ...at, sent, failed: step, error }
    }
    on?.(step, 'done', sent[step])
  }
  return { ...at, sent }
}

/// After the sale closes anyone has this long to make the buy.
export const BUY_TIME = 3600

/// Whether a sale of `sale` seconds, and the buy after it, end before a seal
/// that has `sealedLeft` seconds to run.
export function saleFits(sale: number, sealedLeft: number): boolean {
  return sale + BUY_TIME < sealedLeft
}

/// How many times the wallet asks during the steps that are left. A list of
/// invited wallets or codes too long for one transaction is sent in more;
/// a wallet that is OpenFour's signer itself also signs the creation.
export function confirmations(left: readonly StepName[], o: { invited?: number; perInviteCall?: number; codes?: number; perCodeCall?: number; signsCreation?: boolean } = {}): number {
  const more = (n = 0, per = 0) => (per > 0 && n > per ? Math.ceil((n - per) / per) : 0)
  let n = left.length
  if (left.includes('create') && o.signsCreation) n += 1
  if (left.includes('round')) n += more(o.invited, o.perInviteCall) + more(o.codes, o.perCodeCall)
  return n
}

/// The terms of an opening round as they are chosen before its token exists,
/// in a form that can be kept in the browser's storage. The price limit is
/// not among them: it is taken from OpenFour's price once the token is there,
/// `slip` percent under it, unless `limitText` holds one typed by hand.
export type RoundTerms = {
  /// The ticket size, in the smallest unit of the network's coin.
  size: string
  minTickets: number
  maxTickets: number
  /// How long tickets are sold, in seconds.
  sale: number
  maxPerWallet: number
  minWallets: number
  claimDelay: number
  parts: number
  partInterval: number
  slip: number
  limitText: string
  invited: Address[]
  /// Private invitations, as decimal numbers.
  invitations: string[]
  runner?: Address
  /// The roster the launch is bound to, by its number: the round is then opened with the roster's codes, read
  /// from the chain when it is opened, and with no list of its own.
  roster?: number
}

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0
const isAddr = (v: unknown): v is Address => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v)

/// Terms read back from storage; null unless every field is there and of the right kind.
export function readTerms(text: string | null | undefined): RoundTerms | null {
  if (!text) return null
  let v: Record<string, unknown>
  try {
    v = JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  }
  if (typeof v !== 'object' || v === null) return null
  const counts = ['minTickets', 'maxTickets', 'sale', 'maxPerWallet', 'minWallets', 'claimDelay', 'parts', 'partInterval', 'slip'] as const
  if (!counts.every((k) => isCount(v[k]))) return null
  if (typeof v.size !== 'string' || !/^[1-9]\d*$/.test(v.size)) return null
  if (typeof v.limitText !== 'string') return null
  if (!Array.isArray(v.invited) || !v.invited.every(isAddr)) return null
  if (!Array.isArray(v.invitations) || !v.invitations.every((c) => typeof c === 'string' && /^\d+$/.test(c))) return null
  if (v.runner !== undefined && !isAddr(v.runner)) return null
  if (v.roster !== undefined && !(isCount(v.roster) && v.roster > 0 && Number.isSafeInteger(v.roster))) return null
  // A round for a roster's members has no list of its own.
  if (v.roster !== undefined && (v.invited.length > 0 || v.invitations.length > 0)) return null
  const slip = v.slip as number
  if (slip >= 100 || (v.parts as number) < 1) return null
  return {
    size: v.size,
    minTickets: v.minTickets as number,
    maxTickets: v.maxTickets as number,
    sale: v.sale as number,
    maxPerWallet: v.maxPerWallet as number,
    minWallets: v.minWallets as number,
    claimDelay: v.claimDelay as number,
    parts: v.parts as number,
    partInterval: v.partInterval as number,
    slip,
    limitText: v.limitText,
    invited: v.invited as Address[],
    invitations: v.invitations as string[],
    ...(v.runner !== undefined ? { runner: v.runner as Address } : {}),
    ...(v.roster !== undefined ? { roster: v.roster as number } : {}),
  }
}

/// The price limit per ticket: the one typed, or `slip` percent under the quote. Null if neither gives one.
export function limitFrom(quotePerTicket: bigint | null, slip: number, typed: bigint | null): bigint | null {
  if (typed !== null) return typed > 0n ? typed : null
  if (quotePerTicket === null) return null
  const limit = (quotePerTicket * BigInt(100 - slip)) / 100n
  return limit > 0n ? limit : null
}
