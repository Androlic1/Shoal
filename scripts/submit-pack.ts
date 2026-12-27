// Writes docs/openfour-submit-pack.json: what OpenFour asks for when a module
// made on a developer-owned Registry is handed in for review. The fields are
// those of OpenFour's own pack (developer/startup/scripts/pack-submit.js in
// its developer repository); every value is read from the chain or from this
// repository, none is typed in.
//
// The module and the preset are read from the token the deployment lists as
// launched sealed, so the pack describes what is on the chain, whichever
// version of the module that is. `gitRev` is the last commit that changed the
// contract sources, which stays true when later commits change only documents;
// `sourcesMatch` says whether the code on the chain is the code that the
// sources in this checkout compile to, and `uncommittedSources` whether those
// sources differ from that commit. Build the contracts first (forge build).
//
//   [RPC=https://bsc-testnet-rpc.publicnode.com] [OUT=docs/openfour-submit-pack.json]
// Reads only.
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import * as prettier from 'prettier'
import { createPublicClient, http, keccak256, parseAbi, toBytes, type Address } from 'viem'
import { SEALED_OPENING_TAG } from '../sdk/src/index.js'

const RPC = process.env.RPC ?? 'https://bsc-testnet-rpc.publicnode.com'
const OUT = process.env.OUT ?? new URL('../docs/openfour-submit-pack.json', import.meta.url).pathname
const net = JSON.parse(fs.readFileSync(new URL('../web/src/deployments/bscTestnet.json', import.meta.url), 'utf8')) as {
  chainId: number
  registry: Address
  shoal: Address
  tokens: { address: Address; note: string }[]
}
// The token launched with the preset: the newest one the deployment lists as launched sealed, which carries the module as it is now.
const TOKEN = [...net.tokens].reverse().find((t) => /launched sealed/.test(t.note))?.address
if (!TOKEN) throw new Error('The deployment lists no token launched sealed.')

const client = createPublicClient({ transport: http(RPC) })
const registryAbi = parseAbi([
  'struct Preset { uint256 id; string name; string description; string version; bool active; bool createEnabled; address validator; bytes32 tokenModuleId; bytes32 vaultModuleId; bytes32 curveModuleId; bytes32 tradeModuleId; bytes32 migrateModuleId; bytes32 tokenImplId; bytes32 customDataId; address author; }',
  'function owner() view returns (address)',
  'function openFourCore() view returns (address)',
  'function getPreset(uint256 presetId) view returns (Preset)',
  'function getModuleImplementation(bytes32 moduleKey) view returns (address)',
])
const moduleAbi = parseAbi(['function descriptor() view returns (bytes8 tagId, string tag, string version)', 'function shoal() view returns (address)'])
const coreAbi = parseAbi(['function tokens(address token) view returns (address, address, uint256)'])

if ((await client.getChainId()) !== net.chainId) throw new Error('The node is on another chain.')
const [owner, core] = await Promise.all([
  client.readContract({ address: net.registry, abi: registryAbi, functionName: 'owner' }),
  client.readContract({ address: net.registry, abi: registryAbi, functionName: 'openFourCore' }),
])
// The preset the token was created with, and under it the module's key and the implementation registered for that key.
const presetId = (await client.readContract({ address: core, abi: coreAbi, functionName: 'tokens', args: [TOKEN] }))[2]
const preset = await client.readContract({ address: net.registry, abi: registryAbi, functionName: 'getPreset', args: [presetId] })
if (preset.id !== presetId || presetId === 0n) throw new Error('The Registry has no preset for this token.')
const moduleKey = preset.tradeModuleId
const MODULE = await client.readContract({ address: net.registry, abi: registryAbi, functionName: 'getModuleImplementation', args: [moduleKey] })
const deployedCode = await client.getCode({ address: MODULE })
if (!deployedCode || deployedCode === '0x') throw new Error('The module has no code.')
const [, TAG] = await client.readContract({ address: MODULE, abi: moduleAbi, functionName: 'descriptor' })
if (keccak256(toBytes(TAG)) !== moduleKey) throw new Error("The module's tag is not the key it is registered under.")
const boundTo = await client.readContract({ address: MODULE, abi: moduleAbi, functionName: 'shoal' }).catch(() => null)
if (boundTo?.toLowerCase() !== net.shoal.toLowerCase()) throw new Error('The module is bound to another Shoal.')

// Whether the code on the chain is what the sources here compile to. The address of Shoal is written into the
// code when the module is deployed, so those bytes are left out of the comparison.
const built = JSON.parse(fs.readFileSync(new URL('../contracts/out/SealedOpening.sol/SealedOpening.json', import.meta.url), 'utf8')) as {
  deployedBytecode: { object: string; immutableReferences?: Record<string, { start: number; length: number }[]> }
}
const blank = (code: string) => {
  let hex = code.replace(/^0x/, '').toLowerCase()
  for (const places of Object.values(built.deployedBytecode.immutableReferences ?? {}))
    for (const { start, length } of places) hex = hex.slice(0, start * 2) + '0'.repeat(length * 2) + hex.slice((start + length) * 2)
  return hex
}
const sourcesMatch = blank(deployedCode) === blank(built.deployedBytecode.object)
const SOURCES = ['contracts/src/SealedOpening.sol', 'contracts/src/Shoal.sol']
const git = (args: string) => execSync(`git ${args}`, { encoding: 'utf8', cwd: new URL('..', import.meta.url).pathname }).trim()
// The last commit that changed the contract sources.
const gitRev = git(`log -1 --format=%H -- ${SOURCES.join(' ')}`)
const uncommittedSources = git(`status --porcelain -- ${SOURCES.join(' ')}`) !== ''
// The same token's life against the official Core, as the fork test recorded it.
const lifecycleFile = new URL('../docs/openfour-lifecycle.json', import.meta.url)
const lifecycle = fs.existsSync(lifecycleFile) ? (JSON.parse(fs.readFileSync(lifecycleFile, 'utf8')) as { tradeModuleTag?: string }) : null

const symbol = await client.readContract({ address: TOKEN, abi: parseAbi(['function symbol() view returns (string)']), functionName: 'symbol' })

const pack = {
  kind: 'openfour-submit-pack',
  version: '1',
  gitRev,
  uncommittedSources,
  sourcesMatch,
  chainId: net.chainId,
  preset: {
    id: `shoal-sealed-opening-${TAG.split('_').pop()}`,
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
  sources: SOURCES,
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
  lifecycle: lifecycle
    ? {
        file: 'docs/openfour-lifecycle.json',
        test: 'contracts/test/SealedFork.t.sol: test_fork_a_sealed_token_through_its_whole_life',
        sameModuleAsOnThisRegistry: lifecycle.tradeModuleTag === TAG,
        record: lifecycle,
      }
    : null,
  notes: [
    'The Registry above is developer-owned. Nothing here was written to an official OpenFour Registry.',
    ...(TAG === SEALED_OPENING_TAG ? [] : [`The module on this Registry is ${TAG}; the sources in this repository are ${SEALED_OPENING_TAG}.`]),
    ...(sourcesMatch ? [] : ['The code of the module on this Registry is not what the sources in this checkout compile to.']),
    'The whole life of a sealed token, from the opening buy to migration, was run on a local copy of BNB Chain against the official Core, not on this Registry: see lifecycle.',
    'The one slot this preset changes is the trade module; every other module is the bonding preset of the fork, unchanged.',
    "The module needs no page of its own on four.meme: the opening round is run on Shoal's site, and after its buy the token trades like any other.",
  ],
}
// Written the way the repository's formatter writes JSON, so that the format check passes on the file.
fs.writeFileSync(OUT, await prettier.format(JSON.stringify(pack), { ...(await prettier.resolveConfig(OUT)), parser: 'json' }))
console.log(`written ${OUT}: preset ${presetId} "${preset.name}" (${TAG}) on Registry ${net.registry}, owned by ${owner}`)
console.log(
  `contract sources at ${gitRev}${uncommittedSources ? ', with changes not committed' : ''}; the code on the chain ${sourcesMatch ? 'is' : 'IS NOT'} what they compile to`,
)
