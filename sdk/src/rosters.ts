// Rosters: public lists of invitation codes, each kept by one address. A
// sealed launch can be bound to one, and its opening round must then carry
// exactly that list. See contracts/src/Rosters.sol.
import { zeroAddress, type Address, type Hash, type PublicClient, type WalletClient } from 'viem'
import { rostersAbi } from './abi.js'
import { MAX_INVITATIONS_PER_CALL } from './constants.js'

/// The most members a roster can have, and the most one call adds, as the contract has them.
export const MAX_ROSTER_MEMBERS = 4_095
export const MAX_MEMBERS_PER_CALL = 100
/// The longest name a roster takes, in bytes.
export const MAX_ROSTER_NAME = 64

export type Roster = {
  id: bigint
  /// A label its keeper chose. It proves nothing.
  name: string
  /// The one address that adds members. It never changes.
  keeper: Address
  /// How many members the roster has.
  size: number
  /// The root of the roster's tree now; zero while it has no member.
  root: bigint
}

/// One roster; null if there is none with this number.
export async function readRoster(client: PublicClient, rosters: Address, id: bigint): Promise<Roster | null> {
  if (id <= 0n) return null
  const keeper = await client.readContract({ address: rosters, abi: rostersAbi, functionName: 'keeperOf', args: [id] })
  if (keeper === zeroAddress) return null
  const [name, size, root] = await Promise.all([
    client.readContract({ address: rosters, abi: rostersAbi, functionName: 'nameOf', args: [id] }),
    client.readContract({ address: rosters, abi: rostersAbi, functionName: 'sizeOf', args: [id] }),
    client.readContract({ address: rosters, abi: rostersAbi, functionName: 'rootOf', args: [id] }),
  ])
  return { id, name, keeper, size: Number(size), root }
}

export async function readRosterCount(client: PublicClient, rosters: Address): Promise<bigint> {
  return client.readContract({ address: rosters, abi: rostersAbi, functionName: 'rosterCount' })
}

/// Every roster, newest first.
export async function readRosters(client: PublicClient, rosters: Address): Promise<Roster[]> {
  const count = await readRosterCount(client, rosters)
  const ids = Array.from({ length: Number(count) }, (_, i) => count - BigInt(i))
  const out: Roster[] = []
  for (let i = 0; i < ids.length; i += 8) {
    const page = await Promise.all(ids.slice(i, i + 8).map((id) => readRoster(client, rosters, id)))
    out.push(...page.filter((r): r is Roster => r !== null))
  }
  return out
}

/// A roster's codes in the order they were added. They are commitments: none
/// names a wallet. The list is read up to the size the roster had when the
/// reading began, so it is the whole list of one moment even if the roster
/// grows meanwhile.
export async function readRosterMembers(client: PublicClient, rosters: Address, id: bigint, page = 500): Promise<bigint[]> {
  const size = Number(await client.readContract({ address: rosters, abi: rostersAbi, functionName: 'sizeOf', args: [id] }))
  const all: bigint[] = []
  while (all.length < size) {
    const part = await client.readContract({
      address: rosters,
      abi: rostersAbi,
      functionName: 'membersOf',
      args: [id, BigInt(all.length), BigInt(Math.min(page, size - all.length))],
    })
    if (part.length === 0) break
    all.push(...part)
  }
  return all
}

/// Whether a code is on a roster.
export async function isRosterMember(client: PublicClient, rosters: Address, id: bigint, code: bigint): Promise<boolean> {
  return client.readContract({ address: rosters, abi: rostersAbi, functionName: 'isMember', args: [id, code] })
}

/// Whether a roster has had this root, now or earlier: whether a list with this root was the roster's, whole, at some moment.
export async function wasRosterRoot(client: PublicClient, rosters: Address, id: bigint, root: bigint): Promise<boolean> {
  if (root === 0n) return false
  return client.readContract({ address: rosters, abi: rostersAbi, functionName: 'wasRootOf', args: [id, root] })
}

type Ctx = { publicClient: PublicClient; wallet: WalletClient; rosters: Address }

async function send(ctx: Ctx, request: unknown): Promise<Hash> {
  const hash = await ctx.wallet.writeContract(request as never)
  const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`Transaction ${receipt.transactionHash} failed.`)
  return receipt.transactionHash
}

function account(ctx: Ctx) {
  const a = ctx.wallet.account
  if (!a) throw new Error('The wallet has no account.')
  return a
}

/// What keeps a name from being a roster's name, in words; null if it can be.
export function rosterNameProblem(name: string): string | null {
  const bytes = new TextEncoder().encode(name).length
  if (bytes === 0) return 'Give the roster a name.'
  if (bytes > MAX_ROSTER_NAME) return `A roster's name is at most ${MAX_ROSTER_NAME} characters.`
  return null
}

/// Opens a roster kept by the sending wallet and returns its number.
export async function createRoster(ctx: Ctx, name: string): Promise<{ hash: Hash; id: bigint }> {
  const problem = rosterNameProblem(name)
  if (problem) throw new Error(problem)
  const { request, result } = await ctx.publicClient.simulateContract({ address: ctx.rosters, abi: rostersAbi, functionName: 'create', args: [name], account: account(ctx) })
  const hash = await send(ctx, request)
  const receipt = await ctx.publicClient.getTransactionReceipt({ hash })
  // The number is in the event; the simulated result is only a fallback.
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() === ctx.rosters.toLowerCase() && log.topics.length === 3 && log.topics[1]) return { hash, id: BigInt(log.topics[1]) }
  }
  return { hash, id: result }
}

/// A list of codes cut into the calls that add it: at most `per` codes each.
export function memberBatches(codes: readonly bigint[], per = MAX_MEMBERS_PER_CALL): bigint[][] {
  const out: bigint[][] = []
  for (let i = 0; i < codes.length; i += per) out.push(codes.slice(i, i + per))
  return out
}

/// Adds members to a roster. Only its keeper can; a member is never taken off.
/// Sent in as many transactions as the list needs; returns the last one.
export async function addMembers(ctx: Ctx, id: bigint, codes: readonly bigint[]): Promise<Hash> {
  if (codes.length === 0) throw new Error('Give at least one invitation code.')
  let hash: Hash = '0x'
  for (const batch of memberBatches(codes)) {
    const { request } = await ctx.publicClient.simulateContract({ address: ctx.rosters, abi: rostersAbi, functionName: 'add', args: [id, batch], account: account(ctx) })
    hash = await send(ctx, request)
  }
  return hash
}

export type RosterInvitations = {
  /// Every code of the roster, in the roster's order: the `invitations` a round is opened with.
  invitations: bigint[]
  /// The codes the round's first transaction carries,
  first: bigint[]
  /// and the lists the `invitePrivately` transactions after it carry, in order.
  more: bigint[][]
}

/// A list of codes as `createRound` sends it: the first transaction's part, and the parts sent after it.
export function splitInvitations(codes: readonly bigint[], per = MAX_INVITATIONS_PER_CALL): RosterInvitations {
  return { invitations: [...codes], first: codes.slice(0, per), more: memberBatches(codes.slice(per), per) }
}

/// What the opening round of a launch bound to a roster is opened with: the
/// roster's codes in the roster's order as its private invitations, and no
/// wallet by address. `createRound` sends `first` with the round and `more`
/// right after it. The round's first transaction must already carry as many
/// codes as the round needs wallets, so `minWallets` may be at most
/// `first.length`; this throws, in words, where the roster cannot serve.
export async function rosterInvitations(client: PublicClient, rosters: Address, id: bigint, minWallets = 0): Promise<RosterInvitations> {
  const members = await readRosterMembers(client, rosters, id)
  const problem = rosterListProblem(members.length, minWallets)
  if (problem) throw new Error(problem)
  return splitInvitations(members)
}

/// A round that carries a roster sells its tickets for at least this many seconds after it is named, as the module has it.
export const MIN_ROSTER_SALE = 600
/// The shortest sale to choose for such a round: the module's time and five minutes in which to name it.
export const MIN_ROSTER_SALE_CHOSEN = MIN_ROSTER_SALE + 300

/// What keeps a roster of `size` members from serving a round that needs `minWallets` wallets; null if it can.
/// With `terms`, also what the module asks of the round: room for every member at the limit for one wallet, and
/// a sale long enough, in seconds from the round's opening.
export function rosterListProblem(size: number, minWallets: number, terms?: { maxPerWallet: number; maxTickets: number; sale: number }): string | null {
  if (size === 0) return 'This roster has no members yet.'
  if (terms && terms.maxPerWallet > 0 && size * terms.maxPerWallet > terms.maxTickets)
    return `This roster has ${size} members. At ${terms.maxPerWallet} ticket${terms.maxPerWallet === 1 ? '' : 's'} a wallet they need ${size * terms.maxPerWallet} tickets, so that no member is left without, and the round sells at most ${terms.maxTickets}. Raise the most tickets to ${size * terms.maxPerWallet} or more, or lower what one wallet may take.`
  if (terms && terms.sale < MIN_ROSTER_SALE_CHOSEN)
    return `A round for a roster sells tickets for at least ${MIN_ROSTER_SALE / 60} minutes after it is named. Choose a sale of ${MIN_ROSTER_SALE_CHOSEN / 60} minutes or longer.`
  if (size < minWallets) return `This roster has ${size} member${size === 1 ? '' : 's'}, fewer than the ${minWallets} wallets the round needs.`
  if (minWallets > MAX_INVITATIONS_PER_CALL)
    return `The round's first transaction carries ${MAX_INVITATIONS_PER_CALL} codes, fewer than the ${minWallets} wallets the round needs. Lower the fewest wallets to ${MAX_INVITATIONS_PER_CALL} or less.`
  return null
}
