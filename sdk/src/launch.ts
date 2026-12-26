// A sealed launch from its opener's side: the token created on OpenFour with
// the SealedOpening preset, the price its opening round can expect, and the
// state of the launch read back from the chain.
import {
  decodeAbiParameters,
  encodeAbiParameters,
  encodePacked,
  getAddress,
  isAddress,
  keccak256,
  pad,
  parseAbi,
  zeroAddress,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { coreAbi, openingRuleBroken, readSealedLaunch, registryAbi, sealedOpeningAbi, SEALED_OPENING_TAG, toolsAbi, type SealedLaunch } from './openfour.js'
import { readRounds, type Round } from './round.js'

/// The longest a token may stay sealed, as the module has it.
export const MAX_SEALED_TIME = 14 * 86_400

const createAbi = parseAbi(['function createToken(bytes createArgs, bytes signature) payable returns (address)', 'function signer() view returns (address)'])
const presetAbi = parseAbi([
  'struct Preset { uint256 id; string name; string description; string version; bool active; bool createEnabled; address validator; bytes32 tokenModuleId; bytes32 vaultModuleId; bytes32 curveModuleId; bytes32 tradeModuleId; bytes32 migrateModuleId; bytes32 tokenImplId; bytes32 customDataId; address author; }',
  'function getPreset(uint256 presetId) view returns (Preset)',
  'function getModuleImplementation(bytes32 moduleId) view returns (address)',
])

/// What a creation on OpenFour names. The amounts must be ones the preset's
/// validator accepts; a launch takes them from a token of the same kind.
export type Launch = {
  presetId: bigint
  name: string
  symbol: string
  maxSupply: bigint
  saleAmount: bigint
  raiseAmount: bigint
  quoteAsset: Address
  tradeParams?: Hex
}

const createArgsType = [
  {
    type: 'tuple',
    components: [
      { name: 'requestId', type: 'uint256' },
      { name: 'presetId', type: 'uint256' },
      { name: 'validTimestamp', type: 'uint256' },
      { name: 'createFee', type: 'uint256' },
      { name: 'presaleQuote', type: 'uint256' },
      { name: 'antiSniperEnabled', type: 'bool' },
      { name: 'partner', type: 'address' },
      {
        name: 'initParams',
        type: 'tuple',
        components: [
          { name: 'name', type: 'string' },
          { name: 'symbol', type: 'string' },
          { name: 'tokenUri', type: 'string' },
          { name: 'maxSupply', type: 'uint256' },
          { name: 'saleAmount', type: 'uint256' },
          { name: 'raiseAmount', type: 'uint256' },
          { name: 'quoteAsset', type: 'address' },
          { name: 'tokenSalt', type: 'bytes32' },
          { name: 'tokenParams', type: 'bytes' },
          { name: 'vaultParams', type: 'bytes' },
          { name: 'curveParams', type: 'bytes' },
          { name: 'tradeParams', type: 'bytes' },
          { name: 'migrateParams', type: 'bytes' },
          { name: 'customDataParams', type: 'bytes' },
        ],
      },
    ],
  },
] as const

/// The creation arguments as OpenFour's Core reads them.
export function encodeCreateArgs(l: Launch, requestId: bigint, validTimestamp: bigint): Hex {
  return encodeAbiParameters(createArgsType, [
    {
      requestId,
      presetId: l.presetId,
      validTimestamp,
      createFee: 0n,
      presaleQuote: 0n,
      antiSniperEnabled: false,
      partner: zeroAddress,
      initParams: {
        name: l.name,
        symbol: l.symbol,
        tokenUri: '',
        maxSupply: l.maxSupply,
        saleAmount: l.saleAmount,
        raiseAmount: l.raiseAmount,
        quoteAsset: l.quoteAsset,
        tokenSalt: zeroHash,
        tokenParams: '0x',
        vaultParams: '0x',
        curveParams: '0x',
        tradeParams: l.tradeParams ?? '0x',
        migrateParams: '0x',
        customDataParams: '0x',
      },
    },
  ])
}

/// What the Core's signer signs to let `creator` make exactly this creation,
/// as the raw bytes of a personal message.
export function creationDigest(chainId: number, creator: Address, createArgs: Hex): Hex {
  return keccak256(encodePacked(['string', 'uint256', 'address', 'bytes32'], ['createOpenFourToken', BigInt(chainId), creator, keccak256(createArgs)]))
}

/// The module's parameters for a sealed launch: who names the opening round,
/// and after how many seconds the token opens by itself.
export function sealedTradeParams(opener: Address, sealedFor: number): Hex {
  if (!Number.isInteger(sealedFor) || sealedFor < 1 || sealedFor > MAX_SEALED_TIME) throw new Error('A launch can stay sealed for up to 14 days.')
  return encodeAbiParameters([{ type: 'tuple', components: [{ type: 'address' }, { type: 'uint64' }] }], [[opener, BigInt(sealedFor)]])
}

export type CreationTerms = {
  core: Address
  /// The address whose signature the Core asks for with every creation. On
  /// OpenFour itself that is OpenFour's own signer; on a developer-owned set
  /// it is whoever its owner named.
  signer: Address
  wrappedNative: Address
  /// Whether the preset is on this Registry and takes creations.
  presetOpen: boolean
}

/// Where and on what terms a token can be created with a preset.
export async function readCreationTerms(client: PublicClient, registry: Address, presetId: bigint): Promise<CreationTerms> {
  const core = await client.readContract({ address: registry, abi: registryAbi, functionName: 'openFourCore' })
  const [signer, wrappedNative, preset] = await Promise.all([
    client.readContract({ address: core, abi: createAbi, functionName: 'signer' }),
    client.readContract({ address: core, abi: coreAbi, functionName: 'wrappedNative' }),
    client.readContract({ address: registry, abi: presetAbi, functionName: 'getPreset', args: [presetId] }).catch(() => null),
  ])
  return { core, signer, wrappedNative, presetOpen: preset !== null && preset.id === presetId && preset.active && preset.createEnabled }
}

/// Creates a token on OpenFour and returns its address. `sign` gives the
/// signature of the Core's signer over the creation, see `creationDigest`: a
/// local key signs it here, a wallet that is the signer is asked to.
export async function createToken(
  ctx: { publicClient: PublicClient; wallet: WalletClient },
  core: Address,
  l: Launch,
  sign: (digest: Hex) => Promise<Hex>,
): Promise<{ hash: Hash; token: Address }> {
  const account = ctx.wallet.account
  if (!account) throw new Error('The wallet has no account.')
  const chainId = await ctx.publicClient.getChainId()
  const args = encodeCreateArgs(l, BigInt(Date.now()), (await ctx.publicClient.getBlock()).timestamp + 3600n)
  const signature = await sign(creationDigest(chainId, account.address, args))
  return sendCreation(ctx, core, args, signature)
}

/// Sends a creation whose arguments are already signed for the sending wallet.
export async function sendCreation(
  ctx: { publicClient: PublicClient; wallet: WalletClient },
  core: Address,
  createArgs: Hex,
  signature: Hex,
): Promise<{ hash: Hash; token: Address }> {
  const account = ctx.wallet.account
  if (!account) throw new Error('The wallet has no account.')
  const created = await ctx.publicClient.simulateContract({ address: core, abi: createAbi, functionName: 'createToken', args: [createArgs, signature], account })
  const hash = await ctx.wallet.writeContract(created.request as never)
  const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error('The token was not created.')
  return { hash: receipt.transactionHash, token: created.result }
}

export type SealedTokenTerms = {
  presetId: bigint
  name: string
  symbol: string
  maxSupply: bigint
  saleAmount: bigint
  raiseAmount: bigint
  /// Seconds after which the token opens to everyone if its round has not bought.
  sealedFor: number
}

/// Creates a token with the SealedOpening preset, priced in the native coin,
/// with the sending wallet as the opener: the one address that can name the
/// token's opening round.
export async function createSealedToken(
  ctx: { publicClient: PublicClient; wallet: WalletClient },
  terms: Pick<CreationTerms, 'core' | 'wrappedNative'>,
  t: SealedTokenTerms,
  sign: (digest: Hex) => Promise<Hex>,
): Promise<{ hash: Hash; token: Address }> {
  const opener = ctx.wallet.account?.address
  if (!opener) throw new Error('The wallet has no account.')
  return createToken(ctx, terms.core, sealedLaunchOf(terms.wrappedNative, t, opener), sign)
}

/// The creation a sealed launch names: the preset, the amounts, the native coin as the price, and the opener.
export function sealedLaunchOf(wrappedNative: Address, t: SealedTokenTerms, opener: Address): Launch {
  return {
    presetId: t.presetId,
    name: t.name,
    symbol: t.symbol,
    maxSupply: t.maxSupply,
    saleAmount: t.saleAmount,
    raiseAmount: t.raiseAmount,
    quoteAsset: wrappedNative,
    tradeParams: sealedTradeParams(opener, t.sealedFor),
  }
}

/// What the opening round of a sealed token would get for `budget`, asked from
/// OpenFour's estimator. A sealed token gives no quote to anyone, so the call
/// is made against a copy of the state in which the module's sealed time is
/// over; nothing is sent and nothing on the chain changes. Null if the node
/// cannot make such a call or OpenFour would sell nothing.
export async function estimateOpeningBuy(
  client: PublicClient,
  registry: Address,
  token: Address,
  sealed: Pick<SealedLaunch, 'module' | 'opener'>,
  budget: bigint,
  trader: Address,
): Promise<bigint | null> {
  if (budget === 0n) return null
  try {
    const tools = await client.readContract({ address: registry, abi: registryAbi, functionName: 'openFourTool' })
    const { result } = await client.simulateContract({
      address: tools,
      abi: toolsAbi,
      functionName: 'estimateBuyByBudget',
      args: [token, trader, budget, 0n, '0x'],
      account: trader,
      // The module keeps its opener and the end of the sealed time in one slot; the copy keeps the opener and has no sealed time.
      stateOverride: [{ address: sealed.module, stateDiff: [{ slot: pad('0x02', { size: 32 }), value: pad(sealed.opener, { size: 32 }) }] }],
    })
    return result.tokenAmount === 0n ? null : result.tokenAmount
  } catch {
    return null
  }
}

export type LaunchState = {
  sealed: SealedLaunch
  /// The opener's rounds for this token, newest first.
  rounds: Round[]
  /// The opening round, once it is named.
  opening: Round | null
  /// A round of the opener's that still sells tickets and so can still be named; the newest one.
  candidate: Round | null
  /// A round of the opener's that still sells tickets but whose terms the module would refuse, with the rule it does not meet.
  unfit: { round: Round; why: string } | null
}

/// How far a sealed launch has come, read from the chain alone: the token's
/// module, the opener's rounds for it, and which of them is or can still be
/// the opening round. Null if the token is not a sealed launch of this Shoal.
export async function readLaunch(client: PublicClient, registry: Address, shoal: Address, token: Address): Promise<LaunchState | null> {
  const sealed = await readSealedLaunch(client, registry, token, shoal)
  if (!sealed) return null
  const now = (await client.getBlock()).timestamp
  const rounds = (await readRounds(client, shoal)).filter((r) => r.token.toLowerCase() === token.toLowerCase() && r.creator.toLowerCase() === sealed.opener.toLowerCase())
  const selling = rounds.filter((r) => r.state === 'Open' && r.commitEnd > now)
  const broken = (r: Round) => (sealed.rules ? openingRuleBroken(r, sealed.endRule ? sealed.sealedUntil : undefined) : null)
  const unfit = selling.find((r) => broken(r) !== null)
  return {
    sealed,
    rounds,
    opening: rounds.find((r) => r.id === sealed.openingRound) ?? null,
    candidate: selling.find((r) => broken(r) === null) ?? null,
    unfit: unfit ? { round: unfit, why: broken(unfit)! } : null,
  }
}

// ---- A signer for sealed launches on a test network.
//
// OpenFour's Core takes a creation only with the signature of its signer. On
// OpenFour's own set that is OpenFour. On a developer-owned test set the owner
// may name a key that a service holds, so that any visitor can create a sealed
// token. Such a service signs one thing only: a creation with the SealedOpening
// preset of its deployment, whose opener is the wallet that will send it. It
// writes the creation arguments itself from four values, so nothing else can
// be put before it to sign.

/// Chains whose coin has no value. A launch signer answers on these only.
export const TEST_CHAINS: readonly number[] = [97, 5611, 31337]
/// A signed creation must be sent within this many seconds.
export const LAUNCH_VALID_FOR = 900
/// The shortest sealed time a signer accepts: less leaves no room for a round to close and buy.
export const MIN_SEALED_TIME = 3600

/// A request for a signature that the signer refuses, with the reason for whoever asked.
export class LaunchRefused extends Error {}

/// The preset and the amounts of this deployment's sealed launches. The amounts are ones the preset's validator accepts.
export type LaunchSigning = { presetId: bigint; maxSupply: bigint; saleAmount: bigint; raiseAmount: bigint }

export type LaunchRequest = {
  /// The wallet that will send the creation. It becomes the token's opener.
  creator: Address
  name: string
  symbol: string
  /// Seconds after which the token opens to everyone if its round has not bought.
  sealedFor: number
}

export type SignedLaunch = { createArgs: Hex; signature: Hex; signer: Address; validUntil: number }

/// Reads a request as it came over the wire. Throws `LaunchRefused` for anything but four sane values.
export function readLaunchRequest(body: unknown): LaunchRequest {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new LaunchRefused('The request must name a creator, a name, a symbol and a sealed time.')
  const b = body as Record<string, unknown>
  for (const key of Object.keys(b))
    if (!['creator', 'name', 'symbol', 'sealedFor'].includes(key)) throw new LaunchRefused('The request must name a creator, a name, a symbol and a sealed time, and nothing else.')
  if (typeof b.creator !== 'string' || !isAddress(b.creator, { strict: false }) || /^0x0{40}$/.test(b.creator)) throw new LaunchRefused('The creator is not an address.')
  // Printable characters only: no line breaks, no control or invisible characters.
  if (typeof b.name !== 'string' || b.name !== b.name.trim() || b.name.length < 1 || b.name.length > 32 || !/^[\x20-\x7e]+$/.test(b.name))
    throw new LaunchRefused('The name must be 1 to 32 plain characters.')
  if (typeof b.symbol !== 'string' || !/^[A-Z0-9]{1,10}$/.test(b.symbol)) throw new LaunchRefused('The symbol must be 1 to 10 capital letters and digits.')
  if (typeof b.sealedFor !== 'number' || !Number.isInteger(b.sealedFor) || b.sealedFor < MIN_SEALED_TIME || b.sealedFor > MAX_SEALED_TIME)
    throw new LaunchRefused('The sealed time must be between one hour and 14 days.')
  return { creator: getAddress(b.creator), name: b.name, symbol: b.symbol, sealedFor: b.sealedFor }
}

/// Where a launch signer stands: the chain, the Core it signs for, and what tokens are priced in.
export type LaunchDesk = { chainId: number; core: Address; wrappedNative: Address; signer: Address }

/// Checks that `signer` may sign sealed launches here, and throws `LaunchRefused` with the reason if not:
/// the chain is a test network, the preset is on this Registry and takes creations, its trade module is
/// the SealedOpening module bound to this Shoal contract, and the Core takes this signer's signature.
/// `localCopy` is for a private copy of a chain that keeps the chain's own id.
export async function openLaunchDesk(client: PublicClient, registry: Address, shoal: Address, s: LaunchSigning, signer: Address, localCopy = false): Promise<LaunchDesk> {
  const chainId = await client.getChainId()
  if (!TEST_CHAINS.includes(chainId) && !localCopy) throw new LaunchRefused('Launches are signed on a test network only.')
  const core = await client.readContract({ address: registry, abi: registryAbi, functionName: 'openFourCore' })
  const [coreSigner, wrappedNative, preset] = await Promise.all([
    client.readContract({ address: core, abi: createAbi, functionName: 'signer' }),
    client.readContract({ address: core, abi: coreAbi, functionName: 'wrappedNative' }),
    client.readContract({ address: registry, abi: presetAbi, functionName: 'getPreset', args: [s.presetId] }).catch(() => null),
  ])
  if (!preset || preset.id !== s.presetId || !preset.active || !preset.createEnabled) throw new LaunchRefused('The sealed-opening preset is not open on this Registry.')
  const module = await client.readContract({ address: registry, abi: presetAbi, functionName: 'getModuleImplementation', args: [preset.tradeModuleId] }).catch(() => zeroAddress)
  const [d, bound] = await Promise.all([
    client.readContract({ address: module, abi: sealedOpeningAbi, functionName: 'descriptor' }),
    client.readContract({ address: module, abi: sealedOpeningAbi, functionName: 'shoal' }),
  ]).catch(() => [null, null] as const)
  // Only the module as it is now: an earlier one would name a round that buys after the token has opened.
  if (!d || !bound || d[1] !== SEALED_OPENING_TAG || bound.toLowerCase() !== shoal.toLowerCase())
    throw new LaunchRefused("The preset's trade module is not the sealed-opening module of this Shoal contract.")
  if (coreSigner.toLowerCase() !== signer.toLowerCase()) throw new LaunchRefused("OpenFour's Core does not take this signer's signature.")
  return { chainId, core, wrappedNative, signer }
}

/// Signs one sealed launch. The arguments are written here from the request, so the signature covers a creation
/// with this deployment's preset and amounts, priced in the native coin, with the creator as opener, and no other.
export async function signLaunch(desk: LaunchDesk, s: LaunchSigning, body: unknown, now: number, requestId: bigint, sign: (digest: Hex) => Promise<Hex>): Promise<SignedLaunch> {
  const r = readLaunchRequest(body)
  const validUntil = now + LAUNCH_VALID_FOR
  const createArgs = encodeCreateArgs(
    sealedLaunchOf(desk.wrappedNative, { ...s, name: r.name, symbol: r.symbol, sealedFor: r.sealedFor }, r.creator),
    requestId,
    BigInt(validUntil),
  )
  return { createArgs, signature: await sign(creationDigest(desk.chainId, r.creator, createArgs)), signer: desk.signer, validUntil }
}

/// Whether what a signer returned is the creation that was asked for, to the byte. A wallet sends nothing else.
export function isLaunchAskedFor(signed: SignedLaunch, wrappedNative: Address, s: LaunchSigning, r: LaunchRequest): boolean {
  try {
    const [args] = decodeAbiParameters(createArgsType, signed.createArgs)
    return (
      encodeCreateArgs(sealedLaunchOf(wrappedNative, { ...s, name: r.name, symbol: r.symbol, sealedFor: r.sealedFor }, r.creator), args.requestId, args.validTimestamp) ===
      signed.createArgs
    )
  } catch {
    return false
  }
}

/// How many launches a signer signs: so many an hour for one address it hears from, and so many an hour in all.
export class LaunchBudget {
  private readonly all: number[] = []
  private readonly by = new Map<string, number[]>()
  constructor(
    private readonly perAddress: number,
    private readonly perHour: number,
  ) {}

  /// Null if `who` may have one more signature now, and it is counted; otherwise the reason.
  take(who: string, now: number): string | null {
    const fresh = (times: number[]) => times.filter((t) => now - t < 3_600_000)
    const all = fresh(this.all)
    this.all.splice(0, this.all.length, ...all)
    const mine = fresh(this.by.get(who) ?? [])
    if (all.length >= this.perHour) return 'This signer has signed its launches for this hour. Try again later.'
    if (mine.length >= this.perAddress) return 'Too many launches from this address. Try again in an hour.'
    this.all.push(now)
    this.by.set(who, [...mine, now])
    if (this.by.size > 10_000) for (const [k, v] of this.by) if (fresh(v).length === 0) this.by.delete(k)
    return null
  }
}

/// A refusal for having asked too often, as distinct from a request that is wrong.
export class LaunchLimit extends LaunchRefused {}

export type LaunchSignerOptions = {
  /// The signing key. It signs creations and holds nothing; without it nothing is signed.
  key?: Hex
  signing?: LaunchSigning
  /// Signatures an hour for one address the service hears from (default 3), and in all (default 20).
  perAddress?: number
  perHour?: number
  localCopy?: boolean
}

/// The launch signer of a relayer service: the rules above, the limits, and nothing that shows the key.
export function makeLaunchSigner(client: PublicClient, registry: Address, shoal: Address, o: LaunchSignerOptions) {
  const account = o.key && o.signing ? privateKeyToAccount(o.key) : null
  const signing = o.signing
  const budget = new LaunchBudget(o.perAddress ?? 3, o.perHour ?? 20)
  let known: { at: number; open: boolean } | null = null
  const desk = () => openLaunchDesk(client, registry, shoal, signing!, account!.address, o.localCopy === true)
  return {
    /// Whether a launch would be signed now. Asked of the chain at most once a minute.
    async open(): Promise<boolean> {
      if (!account) return false
      if (known && Date.now() - known.at < 60_000) return known.open
      const open = await desk().then(
        () => true,
        () => false,
      )
      known = { at: Date.now(), open }
      return open
    },
    /// Signs the launch `body` asks for, for the address `who` that the request came from.
    async sign(who: string, body: unknown): Promise<SignedLaunch> {
      if (!account || !signing) throw new LaunchRefused('Launches are not signed here.')
      readLaunchRequest(body)
      const at = await desk()
      const refused = budget.take(who, Date.now())
      if (refused) throw new LaunchLimit(refused)
      const now = Number((await client.getBlock()).timestamp)
      const requestId = BigInt(`0x${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')}`)
      return signLaunch(at, signing, body, now, requestId, (raw) => account.signMessage({ message: { raw } }))
    },
  }
}
