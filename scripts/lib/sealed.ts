// The SealedOpening module on a Registry: its implementation registered as a trade module, and a preset that uses it.
import { createWalletClient, http, keccak256, parseAbi, parseEther, toBytes, type Address, type Chain, type Hex, type PublicClient, type TestClient, type WalletClient } from 'viem'
import { SEALED_OPENING_TAG } from '../../sdk/src/openfour.js'
import { deployRosters, deploySealedOpening } from './deploy.js'

export const registryAdminAbi = parseAbi([
  'struct Meta { bytes32 moduleId; string version; string name; string description; address author; uint16 feeShareBps; }',
  'struct Preset { uint256 id; string name; string description; string version; bool active; bool createEnabled; address validator; bytes32 tokenModuleId; bytes32 vaultModuleId; bytes32 curveModuleId; bytes32 tradeModuleId; bytes32 migrateModuleId; bytes32 tokenImplId; bytes32 customDataId; address author; }',
  'function owner() view returns (address)',
  'function setSigner(address signer)',
  'function openFourCore() view returns (address)',
  'function getPresetIds() view returns (uint256[])',
  'function getPreset(uint256 presetId) view returns (Preset)',
  'function upsertModule(bytes32 moduleKey, address implementation, uint8 kind, Meta metadata, bool active)',
  'function upsertPreset(Preset preset)',
])

/// The version the module and its preset are registered with.
export const SEALED_VERSION = '5.0.0'
/// The key the module is registered under, and the number of its preset. Each version of the module has its own of
/// both, so a token made with an earlier one keeps the module it was made with.
export const SEALED_MODULE_KEY = keccak256(toBytes(SEALED_OPENING_TAG))
export const SEALED_PRESET_ID = BigInt(keccak256(toBytes('shoal.sealed_opening.v6'))) % 10n ** 12n

/// Registers `implementation` as the sealed-opening trade module and a preset that is `basePreset` with the trade
/// slot changed to it. `write` sends a call to the Registry as its owner and returns once it is in a block.
export async function registerSealedOpening(
  publicClient: PublicClient,
  registry: Address,
  o: { implementation: Address; basePreset: bigint; author: Address },
  write: (call: { functionName: 'upsertModule' | 'upsertPreset'; args: readonly unknown[] }) => Promise<void>,
): Promise<{ moduleKey: Hex; presetId: bigint; baseName: string }> {
  const meta = {
    moduleId: SEALED_MODULE_KEY,
    version: SEALED_VERSION,
    name: 'SealedOpening',
    description:
      'The first buy of the launch is a Shoal round that needs at least 10 wallets, none above a tenth, and must buy before the seal ends; nobody buys before it. A launch can be bound to a roster kept by another address than its opener.',
    author: o.author,
    feeShareBps: 0,
  }
  await write({ functionName: 'upsertModule', args: [SEALED_MODULE_KEY, o.implementation, 3, meta, true] })
  const base = await publicClient.readContract({ address: registry, abi: registryAdminAbi, functionName: 'getPreset', args: [o.basePreset] })
  const preset = {
    ...base,
    id: SEALED_PRESET_ID,
    name: 'Shoal sealed opening',
    description: 'A bonding-curve launch that stays shut until a Shoal round has made the first buy.',
    version: SEALED_VERSION,
    active: true,
    createEnabled: true,
    tradeModuleId: SEALED_MODULE_KEY,
    author: o.author,
  }
  await write({ functionName: 'upsertPreset', args: [preset] })
  return { moduleKey: SEALED_MODULE_KEY, presetId: SEALED_PRESET_ID, baseName: base.name }
}

/// On a private copy of a chain, where anyone may stand in for an owner: tells the Core to take creations signed
/// by `signer`, deploys Rosters and the module, and registers the module with a preset made from `basePreset`.
/// On BNB Chain itself all of this is OpenFour's to do.
export async function sealOnLocalCopy(
  at: { publicClient: PublicClient; test: TestClient; chain: Chain; rpc: string },
  deployer: WalletClient,
  o: { registry: Address; shoal: Address; basePreset: bigint; signer: Address },
): Promise<{ rosters: Address; module: Address; presetId: bigint; core: Address }> {
  const { publicClient, test, chain, rpc } = at
  const core = await publicClient.readContract({ address: o.registry, abi: registryAdminAbi, functionName: 'openFourCore' })
  /// Sends calls as the owner of an OpenFour contract.
  const asOwnerOf = async (target: Address, send: (owner: WalletClient) => Promise<Hex>) => {
    const owner = await publicClient.readContract({ address: target, abi: registryAdminAbi, functionName: 'owner' })
    await test.setBalance({ address: owner, value: parseEther('1') })
    await test.impersonateAccount({ address: owner })
    await publicClient.waitForTransactionReceipt({ hash: await send(createWalletClient({ account: owner, chain, transport: http(rpc) })) })
    await test.stopImpersonatingAccount({ address: owner })
  }
  await asOwnerOf(core, (owner) => owner.writeContract({ address: core, abi: registryAdminAbi, functionName: 'setSigner', args: [o.signer], account: owner.account!, chain }))
  const rosters = await deployRosters(publicClient, deployer)
  const module = await deploySealedOpening(publicClient, deployer, o.shoal, rosters)
  const { presetId } = await registerSealedOpening(publicClient, o.registry, { implementation: module, basePreset: o.basePreset, author: deployer.account!.address }, (call) =>
    asOwnerOf(o.registry, (owner) => owner.writeContract({ address: o.registry, abi: registryAdminAbi, ...call, account: owner.account!, chain } as never)),
  )
  return { rosters, module, presetId, core }
}
