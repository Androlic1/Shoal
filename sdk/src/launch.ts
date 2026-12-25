// A sealed launch from its opener's side: the token created on OpenFour with
// the SealedOpening preset, the price its opening round can expect, and the
// state of the launch read back from the chain.
import { encodeAbiParameters, encodePacked, keccak256, pad, parseAbi, zeroAddress, zeroHash, type Address, type Hash, type Hex, type PublicClient, type WalletClient } from 'viem'
import { coreAbi, readSealedLaunch, registryAbi, toolsAbi, type SealedLaunch } from './openfour.js'
import { readRounds, type Round } from './round.js'

/// The longest a token may stay sealed, as the module has it.
export const MAX_SEALED_TIME = 14 * 86_400

const createAbi = parseAbi(['function createToken(bytes createArgs, bytes signature) payable returns (address)', 'function signer() view returns (address)'])
const presetAbi = parseAbi([
  'struct Preset { uint256 id; string name; string description; string version; bool active; bool createEnabled; address validator; bytes32 tokenModuleId; bytes32 vaultModuleId; bytes32 curveModuleId; bytes32 tradeModuleId; bytes32 migrateModuleId; bytes32 tokenImplId; bytes32 customDataId; address author; }',
  'function getPreset(uint256 presetId) view returns (Preset)',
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

/// The creation arguments as OpenFour's Core reads them.
export function encodeCreateArgs(l: Launch, requestId: bigint, validTimestamp: bigint): Hex {
  return encodeAbiParameters(
    [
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
    ],
    [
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
    ],
  )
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
  const created = await ctx.publicClient.simulateContract({ address: core, abi: createAbi, functionName: 'createToken', args: [args, signature], account })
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
  return createToken(
    ctx,
    terms.core,
    {
      presetId: t.presetId,
      name: t.name,
      symbol: t.symbol,
      maxSupply: t.maxSupply,
      saleAmount: t.saleAmount,
      raiseAmount: t.raiseAmount,
      quoteAsset: terms.wrappedNative,
      tradeParams: sealedTradeParams(opener, t.sealedFor),
    },
    sign,
  )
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
}

/// How far a sealed launch has come, read from the chain alone: the token's
/// module, the opener's rounds for it, and which of them is or can still be
/// the opening round. Null if the token is not a sealed launch of this Shoal.
export async function readLaunch(client: PublicClient, registry: Address, shoal: Address, token: Address): Promise<LaunchState | null> {
  const sealed = await readSealedLaunch(client, registry, token, shoal)
  if (!sealed) return null
  const now = (await client.getBlock()).timestamp
  const rounds = (await readRounds(client, shoal)).filter((r) => r.token.toLowerCase() === token.toLowerCase() && r.creator.toLowerCase() === sealed.opener.toLowerCase())
  return {
    sealed,
    rounds,
    opening: rounds.find((r) => r.id === sealed.openingRound) ?? null,
    candidate: rounds.find((r) => r.state === 'Open' && r.commitEnd > now) ?? null,
  }
}
