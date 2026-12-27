import type { Address, PublicClient } from 'viem'

/// The parts of OpenFour's public interfaces that Shoal's tools read.
export const registryAbi = [
  { type: 'function', name: 'openFourCore', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'openFourTool', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
] as const

export const coreAbi = [
  { type: 'function', name: 'wrappedNative', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  {
    type: 'function',
    name: 'tokens',
    stateMutability: 'view',
    inputs: [{ type: 'address' }],
    outputs: [
      { name: 'version', type: 'uint32' },
      { name: 'creator', type: 'address' },
      { name: 'presetId', type: 'uint256' },
      { name: 'token', type: 'address' },
      { name: 'name', type: 'string' },
      { name: 'symbol', type: 'string' },
      { name: 'maxSupply', type: 'uint256' },
      { name: 'saleAmount', type: 'uint256' },
      { name: 'raiseAmount', type: 'uint256' },
      { name: 'quoteAsset', type: 'address' },
      { name: 'vault', type: 'address' },
      { name: 'curveModule', type: 'address' },
      { name: 'tradeModule', type: 'address' },
      { name: 'migrateModule', type: 'address' },
      { name: 'tokenModule', type: 'address' },
      { name: 'customData', type: 'address' },
      { name: 'createBlock', type: 'uint256' },
      { name: 'exists', type: 'bool' },
      { name: 'paused', type: 'bool' },
      { name: 'antiSniperEnabled', type: 'bool' },
    ],
  },
] as const

export const vaultAbi = [{ type: 'function', name: 'phase', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] }] as const

/// OpenFourTools.estimateBuyByBudget is not a view, so it is called statically.
export const toolsAbi = [
  {
    type: 'function',
    name: 'estimateBuyByBudget',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'token', type: 'address' },
      { name: 'trader', type: 'address' },
      { name: 'maxPayAmount', type: 'uint256' },
      { name: 'options', type: 'uint256' },
      { name: 'proof', type: 'bytes' },
    ],
    outputs: [
      {
        name: 'estimate',
        type: 'tuple',
        components: [
          { name: 'curveQuote', type: 'uint256' },
          { name: 'totalFee', type: 'uint256' },
          { name: 'userPays', type: 'uint256' },
          { name: 'userReceives', type: 'uint256' },
          { name: 'tokenAmount', type: 'uint256' },
          { name: 'executionPrice', type: 'uint256' },
        ],
      },
    ],
  },
] as const

const estimateOut = [
  {
    name: 'estimate',
    type: 'tuple',
    components: [
      { name: 'curveQuote', type: 'uint256' },
      { name: 'totalFee', type: 'uint256' },
      { name: 'userPays', type: 'uint256' },
      { name: 'userReceives', type: 'uint256' },
      { name: 'tokenAmount', type: 'uint256' },
      { name: 'executionPrice', type: 'uint256' },
    ],
  },
] as const

export const sellAbi = [
  {
    type: 'function',
    name: 'estimateSell',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'token', type: 'address' },
      { name: 'trader', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'options', type: 'uint256' },
      { name: 'proof', type: 'bytes' },
    ],
    outputs: estimateOut,
  },
] as const

/// What selling `amount` of a token on OpenFour would pay right now, after
/// fees, in what the token is priced in; null if OpenFour would not take the sale.
export async function estimateSell(client: PublicClient, registry: Address, token: Address, amount: bigint, trader: Address): Promise<bigint | null> {
  if (amount === 0n) return null
  try {
    const tools = await client.readContract({ address: registry, abi: registryAbi, functionName: 'openFourTool' })
    const { result } = await client.simulateContract({ address: tools, abi: sellAbi, functionName: 'estimateSell', args: [token, trader, amount, 0n, '0x'], account: trader })
    return result.userReceives === 0n ? null : result.userReceives
  } catch {
    return null
  }
}

export const PHASES = ['Created', 'Trading', 'MigratePending', 'Migrated', 'Terminal', 'SoldOut'] as const

export type OpenFourToken = {
  exists: boolean
  tradable: boolean
  nativeQuoted: boolean
  /// What the token is priced in: null for the native coin.
  quote: Address | null
  paused: boolean
  phase: (typeof PHASES)[number] | 'Unknown'
  name: string
  symbol: string
  presetId: bigint
  antiSniper: boolean
  reason?: string
}

/// What OpenFour says about a token, and whether a Shoal round can buy it.
export async function readOpenFourToken(client: PublicClient, registry: Address, token: Address): Promise<OpenFourToken> {
  const core = await client.readContract({ address: registry, abi: registryAbi, functionName: 'openFourCore' })
  const [t, wrapped] = await Promise.all([
    client.readContract({ address: core, abi: coreAbi, functionName: 'tokens', args: [token] }),
    client.readContract({ address: core, abi: coreAbi, functionName: 'wrappedNative' }),
  ])
  const exists = t[17]
  if (!exists) {
    return {
      exists,
      tradable: false,
      nativeQuoted: false,
      quote: null,
      paused: false,
      phase: 'Unknown',
      name: '',
      symbol: '',
      presetId: 0n,
      antiSniper: false,
      reason: 'OpenFour does not know this token.',
    }
  }
  const phaseNo = await client.readContract({ address: t[10], abi: vaultAbi, functionName: 'phase' })
  const phase = PHASES[phaseNo] ?? 'Unknown'
  const nativeQuoted = t[9].toLowerCase() === wrapped.toLowerCase()
  const paused = t[18]
  const tradable = !paused && phaseNo === 1
  const reason = paused ? 'Trading of this token is paused.' : phaseNo !== 1 ? `This token is in the ${phase} phase, not Trading.` : undefined
  return { exists, tradable, nativeQuoted, quote: nativeQuoted ? null : t[9], paused, phase, name: t[4], symbol: t[5], presetId: t[2], antiSniper: t[19], reason }
}

/// How many tokens OpenFour would sell right now for `budget` of what the token is priced in,
/// or null if it would sell none. Asked from OpenFour's own estimator.
export async function estimateBuy(client: PublicClient, registry: Address, token: Address, budget: bigint, trader: Address): Promise<bigint | null> {
  const tools = await client.readContract({ address: registry, abi: registryAbi, functionName: 'openFourTool' })
  try {
    const { result } = await client.simulateContract({
      address: tools,
      abi: toolsAbi,
      functionName: 'estimateBuyByBudget',
      args: [token, trader, budget, 0n, '0x'],
      account: trader,
    })
    return result.tokenAmount === 0n ? null : result.tokenAmount
  } catch {
    return null
  }
}

const sealedAbi = [
  { type: 'function', name: 'descriptor', stateMutability: 'view', inputs: [], outputs: [{ type: 'bytes8' }, { type: 'string' }, { type: 'string' }] },
  { type: 'function', name: 'shoal', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'opener', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'function', name: 'sealedUntil', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint64' }] },
  { type: 'function', name: 'openingRound', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'opened', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'nameOpeningRound', stateMutability: 'nonpayable', inputs: [{ name: 'id', type: 'uint256' }], outputs: [] },
  { type: 'error', name: 'NotTheOpener', inputs: [] },
  { type: 'error', name: 'OpeningRoundAlreadyNamed', inputs: [{ name: 'id', type: 'uint256' }] },
  { type: 'error', name: 'NotTheOpenersRoundForThisToken', inputs: [] },
  { type: 'error', name: 'RoundIsNotSelling', inputs: [] },
  { type: 'function', name: 'meetsOpeningRules', stateMutability: 'view', inputs: [{ name: 'id', type: 'uint256' }], outputs: [{ type: 'bool' }] },
  {
    type: 'error',
    name: 'OpeningRoundNeedsMoreWallets',
    inputs: [
      { name: 'minWallets', type: 'uint32' },
      { name: 'needed', type: 'uint32' },
    ],
  },
  {
    type: 'error',
    name: 'OpeningRoundWalletShareTooLarge',
    inputs: [
      { name: 'maxPerWallet', type: 'uint32' },
      { name: 'minTickets', type: 'uint32' },
    ],
  },
  {
    type: 'error',
    name: 'OpeningRoundReleasesTooFast',
    inputs: [
      { name: 'parts', type: 'uint8' },
      { name: 'lastPartAfter', type: 'uint256' },
    ],
  },
  {
    type: 'error',
    name: 'OpeningRoundCanBuyAfterTheSeal',
    inputs: [
      { name: 'buysUntil', type: 'uint64' },
      { name: 'sealedUntil', type: 'uint64' },
    ],
  },
  { type: 'error', name: 'SealedUntilTheOpeningRound', inputs: [{ name: 'sealedUntil', type: 'uint64' }] },
  { type: 'function', name: 'roster', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'rosterRoot', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'rosters', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { type: 'error', name: 'OpeningRoundInvitesByAddress', inputs: [{ name: 'invited', type: 'uint32' }] },
  {
    type: 'error',
    name: 'OpeningRoundHasNoRoomForTheRoster',
    inputs: [
      { name: 'members', type: 'uint32' },
      { name: 'maxPerWallet', type: 'uint32' },
      { name: 'maxTickets', type: 'uint32' },
    ],
  },
  {
    type: 'error',
    name: 'OpeningRoundSellsTooBriefly',
    inputs: [
      { name: 'sellsUntil', type: 'uint64' },
      { name: 'earliest', type: 'uint64' },
    ],
  },
  {
    type: 'error',
    name: 'OpeningRoundIsNotTheRoster',
    inputs: [
      { name: 'roster', type: 'uint256' },
      { name: 'listRoot', type: 'uint256' },
    ],
  },
] as const
export const sealedOpeningAbi = sealedAbi

/// What OpenFour's Core answers when a trade module refuses a trade, so that a refused buy can be named.
/// Measured against two Cores. The official Core on BNB Chain passes the module's own reason on unchanged for
/// a buy of an exact amount and for a sale, here `SealedUntilTheOpeningRound`. The Core of OpenFour's
/// fork-deploy kit, as set up on BNB Chain's test network, answers `CoreErrTradeRejected` for both. Both answer
/// `CoreErrBudgetNotExecutable` for a buy by budget, which is how a Shoal round buys, and `CoreErrTradeMax`
/// for a buy above the largest amount the module allows.
export const coreRefusalAbi = [
  { type: 'error', name: 'CoreErrTradeRejected', inputs: [] },
  { type: 'error', name: 'CoreErrBudgetNotExecutable', inputs: [] },
  { type: 'error', name: 'CoreErrTradeMax', inputs: [] },
  { type: 'error', name: 'SealedUntilTheOpeningRound', inputs: [{ name: 'sealedUntil', type: 'uint64' }] },
] as const

/// The module as it is now: it names a round only if the round's terms meet the rules for an opening round,
/// the last of which is that the round cannot buy once the token's sealed time has run out, and a launch
/// can be bound to a roster whose list its opening round must carry.
export const SEALED_OPENING_TAG = 'module.trade.shoal_sealed_opening_v6'
/// The module one version earlier, with rosters: it would name a round that carries the roster's list of an earlier
/// moment, with members left out, and asked nothing of the round's room or of how long it sells. A token launched
/// with it is read as a sealed launch bound to its roster.
export const SEALED_OPENING_TAG_ROSTER_OF_ANY_MOMENT = 'module.trade.shoal_sealed_opening_v5'
/// The module with every rule on the round's terms and without rosters. A token launched with it is a sealed
/// launch bound to no roster.
export const SEALED_OPENING_TAG_BEFORE_ROSTERS = 'module.trade.shoal_sealed_opening_v4'
/// The module with the rules on wallets and shares and without the rule on time: it would name a round that
/// can still buy after the token has opened to everyone. A token launched with it is read as a sealed launch.
export const SEALED_OPENING_TAG_BEFORE_END_RULE = 'module.trade.shoal_sealed_opening_v3'
/// The module before any of those rules. A token launched with it is still a sealed launch, and is read as one.
export const SEALED_OPENING_TAG_BEFORE_RULES = 'module.trade.shoal_sealed_opening_v2'

/// What the SealedOpening module asks of a round before it can be named a
/// launch's opening round. The numbers are constants of the module.
export const OPENING_RULES = {
  /// The round must need at least this many different wallets to buy.
  minWallets: 10,
  /// No wallet may take more than one part in this many of the fewest tickets the round buys with.
  shareDivisor: 10,
  /// A share is released in at least this many parts,
  minParts: 2,
  /// the last of them no sooner than this many seconds after the buy.
  minReleaseTime: 3600,
} as const

export type OpeningTerms = {
  minTickets: number
  maxPerWallet: number
  minWallets: number
  claimDelay: number
  parts: number
  partInterval: number
  /// The time before which the round's buy must be made, in seconds.
  executeEnd?: bigint
}

const utc = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString().replace('.000Z', 'Z')

/// The first rule for an opening round that these terms do not meet, in words; null if they meet them all.
/// With `sealedUntil`, the time the token's seal ends, the rule on time is checked as well: the round's buy
/// must not be possible once the token has opened to everyone.
export function openingRuleBroken(t: OpeningTerms, sealedUntil?: bigint): string | null {
  const r = OPENING_RULES
  if (t.minWallets < r.minWallets) return `An opening round must need at least ${r.minWallets} different wallets.`
  if (t.maxPerWallet < 1 || t.maxPerWallet * r.shareDivisor > t.minTickets)
    return t.maxPerWallet < 1
      ? 'An opening round needs a limit per wallet.'
      : `No wallet may take more than a tenth of an opening round: with ${t.maxPerWallet} per wallet the fewest tickets must be ${t.maxPerWallet * r.shareDivisor} or more.`
  if (t.parts < r.minParts || t.claimDelay + (t.parts - 1) * t.partInterval < r.minReleaseTime)
    return `An opening round pays shares in at least ${r.minParts} parts, the last an hour or more after the buy.`
  if (sealedUntil !== undefined && t.executeEnd !== undefined && t.executeEnd > sealedUntil)
    return `An opening round must not be able to buy after the token has opened to everyone: its buy can be made until ${utc(t.executeEnd)}, and the token is sealed only until ${utc(sealedUntil)}.`
  return null
}

export type SealedLaunch = {
  module: Address
  /// Who names the opening round.
  opener: Address
  sealedUntil: bigint
  /// The one round that may make the first buy; zero while the opener has named none.
  openingRound: bigint
  /// Whether that round has made its buy.
  opened: boolean
  /// Whether the module holds the opening round to the rules on wallets and shares. False for a token launched before the rules.
  rules: boolean
  /// Whether the module also refuses a round that can buy after the sealed time. False for a token launched before that rule.
  endRule: boolean
  /// The roster the launch is bound to: only its members take tickets in the opening round. Zero for none, and for a token launched before rosters.
  roster: bigint
  /// The root of the opening round's list when it was named, for a launch bound to a roster; zero otherwise. The round buys only while its list still has this root.
  rosterRoot: bigint
  /// The contract the roster is on; null for a token launched before rosters.
  rosters: Address | null
}

/// If the token was launched with the SealedOpening trade module bound to this
/// Shoal: who names its opening round, which round that is, whether it has
/// bought, and until when the token stays sealed; null for any other token.
export async function readSealedLaunch(client: PublicClient, registry: Address, token: Address, shoal: Address): Promise<SealedLaunch | null> {
  try {
    const core = await client.readContract({ address: registry, abi: registryAbi, functionName: 'openFourCore' })
    const t = await client.readContract({ address: core, abi: coreAbi, functionName: 'tokens', args: [token] })
    const module = t[12]
    if (!t[17] || /^0x0+$/.test(module)) return null
    const [d, bound, opener, sealedUntil, openingRound, opened] = await Promise.all([
      client.readContract({ address: module, abi: sealedAbi, functionName: 'descriptor' }),
      client.readContract({ address: module, abi: sealedAbi, functionName: 'shoal' }),
      client.readContract({ address: module, abi: sealedAbi, functionName: 'opener' }),
      client.readContract({ address: module, abi: sealedAbi, functionName: 'sealedUntil' }),
      client.readContract({ address: module, abi: sealedAbi, functionName: 'openingRound' }),
      client.readContract({ address: module, abi: sealedAbi, functionName: 'opened' }),
    ])
    if (
      ![
        SEALED_OPENING_TAG,
        SEALED_OPENING_TAG_ROSTER_OF_ANY_MOMENT,
        SEALED_OPENING_TAG_BEFORE_ROSTERS,
        SEALED_OPENING_TAG_BEFORE_END_RULE,
        SEALED_OPENING_TAG_BEFORE_RULES,
      ].includes(d[1]) ||
      bound.toLowerCase() !== shoal.toLowerCase()
    )
      return null
    // A module from before rosters has none of these three; a read of them that fails means the launch is bound to no roster.
    const [roster, rosterRoot, rosters] =
      d[1] === SEALED_OPENING_TAG || d[1] === SEALED_OPENING_TAG_ROSTER_OF_ANY_MOMENT
        ? await Promise.all([
            client.readContract({ address: module, abi: sealedAbi, functionName: 'roster' }).catch(() => 0n),
            client.readContract({ address: module, abi: sealedAbi, functionName: 'rosterRoot' }).catch(() => 0n),
            client.readContract({ address: module, abi: sealedAbi, functionName: 'rosters' }).catch(() => null),
          ])
        : [0n, 0n, null]
    return {
      module,
      opener,
      sealedUntil,
      openingRound,
      opened,
      rules: d[1] !== SEALED_OPENING_TAG_BEFORE_RULES,
      endRule: d[1] === SEALED_OPENING_TAG || d[1] === SEALED_OPENING_TAG_ROSTER_OF_ANY_MOMENT || d[1] === SEALED_OPENING_TAG_BEFORE_ROSTERS,
      roster: rosters === null ? 0n : roster,
      rosterRoot: rosters === null ? 0n : rosterRoot,
      rosters,
    }
  } catch {
    return null
  }
}
