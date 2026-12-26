// Writes docs/openfour-submit-pack.json: what OpenFour asks for when a module
// made on a developer-owned Registry is handed in for review. The fields are
// those of OpenFour's own pack (developer/startup/scripts/pack-submit.js in
// its developer repository); every value is read from the chain or from this
// repository, none is typed in.
//
//   [RPC=https://bsc-testnet-rpc.publicnode.com] [OUT=docs/openfour-submit-pack.json]
// Reads only.
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import { createPublicClient, http, keccak256, parseAbi, toBytes, type Address } from 'viem'

const RPC = process.env.RPC ?? 'https://bsc-testnet-rpc.publicnode.com'
const OUT = process.env.OUT ?? new URL('../docs/openfour-submit-pack.json', import.meta.url).pathname
const net = JSON.parse(fs.readFileSync(new URL('../web/src/deployments/bscTestnet.json', import.meta.url), 'utf8')) as {
  chainId: number
  registry: Address
  shoal: Address
  tokens: { address: Address; note: string }[]
}
const TAG = 'module.trade.shoal_sealed_opening_v3'
// The token launched with the preset: the one the deployment lists as launched sealed.
const TOKEN = net.tokens.find((t) => /launched sealed/.test(t.note))?.address
if (!TOKEN) throw new Error('The deployment lists no token launched sealed.')

const client = createPublicClient({ transport: http(RPC) })
const registryAbi = parseAbi([
  'struct Preset { uint256 id; string name; string description; string version; bool active; bool createEnabled; address validator; bytes32 tokenModuleId; bytes32 vaultModuleId; bytes32 curveModuleId; bytes32 tradeModuleId; bytes32 migrateModuleId; bytes32 tokenImplId; bytes32 customDataId; address author; }',
  'function owner() view returns (address)',
  'function openFourCore() view returns (address)',
  'function getPreset(uint256 presetId) view returns (Preset)',
  'function getModuleImplementation(bytes32 moduleKey) view returns (address)',
])
const moduleAbi = parseAbi(['function descriptor() view returns (bytes32 id, string version, uint8 kind)', 'function shoal() view returns (address)'])

if ((await client.getChainId()) !== net.chainId) throw new Error('The node is on another chain.')
const moduleKey = keccak256(toBytes(TAG))
const presetId = BigInt(keccak256(toBytes('shoal.sealed_opening.v3'))) % 10n ** 12n
// The implementation registered under the tag.
const MODULE = await client.readContract({ address: net.registry, abi: registryAbi, functionName: 'getModuleImplementation', args: [moduleKey] })
const [owner, core, preset] = await Promise.all([
  client.readContract({ address: net.registry, abi: registryAbi, functionName: 'owner' }),
  client.readContract({ address: net.registry, abi: registryAbi, functionName: 'openFourCore' }),
  client.readContract({ address: net.registry, abi: registryAbi, functionName: 'getPreset', args: [presetId] }),
])
if (preset.id !== presetId) throw new Error('The Registry has no such preset.')
if (preset.tradeModuleId !== moduleKey) throw new Error("The preset's trade module is not this module.")
if (!(await client.getCode({ address: MODULE }))) throw new Error('The module has no code.')
const boundTo = await client.readContract({ address: MODULE, abi: moduleAbi, functionName: 'shoal' }).catch(() => null)
if (boundTo?.toLowerCase() !== net.shoal.toLowerCase()) throw new Error('The module is bound to another Shoal.')

const symbol = await client.readContract({ address: TOKEN, abi: parseAbi(['function symbol() view returns (string)']), functionName: 'symbol' })

const pack = {
  kind: 'openfour-submit-pack',
  version: '1',
  gitRev: execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim(),
  chainId: net.chainId,
  preset: {
    id: 'shoal-sealed-opening-v3',
    name: preset.name,
    description: preset.description,
    version: preset.version,
    modules: {
      token: { reuse: 'fork', moduleId: preset.tokenModuleId },
      vault: { reuse: 'fork', moduleId: preset.vaultModuleId },
      curve: { reuse: 'fork', moduleId: preset.curveModuleId },
      trade: { contract: 'SealedOpening', tag: TAG, moduleId: preset.tradeModuleId, implementation: MODULE },
      migrate: { reuse: 'fork', moduleId: preset.migrateModuleId },
    },
    validator: preset.validator,
    tokenImpl: { reuse: 'fork', tokenImplId: preset.tokenImplId },
  },
  sources: ['contracts/src/SealedOpening.sol', 'contracts/src/Shoal.sol'],
  tests: ['contracts/test/SealedOpening.t.sol', 'contracts/test/SealedFork.t.sol'],
  review: 'docs/OPENFOUR_REVIEW.md',
  registration: {
    registry: net.registry,
    registryOwner: owner,
    core,
    presetId: presetId.toString(),
    tokenImplId: preset.tokenImplId,
    moduleKeys: { trade: moduleKey },
  },
  forkRegistry: net.registry,
  dependsOn: { shoal: net.shoal },
  tokens: [{ address: TOKEN, symbol, presetId: presetId.toString(), note: 'Launched with the preset; its first trade was the buy of the round its opener ran.' }],
  notes: [
    'The Registry above is developer-owned. Nothing here was written to an official OpenFour Registry.',
    'The one slot this preset changes is the trade module; every other module is the bonding preset of the fork, unchanged.',
    "The module needs no page of its own on four.meme: the opening round is run on Shoal's site, and after its buy the token trades like any other.",
  ],
}
fs.writeFileSync(OUT, `${JSON.stringify(pack, null, 2)}\n`)
console.log(`written ${OUT}: preset ${presetId} "${preset.name}" on Registry ${net.registry}, owned by ${owner}`)
