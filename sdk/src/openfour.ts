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

/// What selling `amount` of a token on OpenFour would pay right now in native
/// coin, after fees; null if OpenFour would not take the sale.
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
  const tradable = nativeQuoted && !paused && phaseNo === 1
  const reason = !nativeQuoted
    ? 'This token is not priced in the native coin.'
    : paused
      ? 'Trading of this token is paused.'
      : phaseNo !== 1
        ? `This token is in the ${phase} phase, not Trading.`
        : undefined
  return { exists, tradable, nativeQuoted, paused, phase, name: t[4], symbol: t[5], presetId: t[2], antiSniper: t[19], reason }
}

/// How many tokens OpenFour would sell right now for `budget` of native coin,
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
