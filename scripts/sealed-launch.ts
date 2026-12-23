// A launch on OpenFour whose first buy is a Shoal round.
//
// Registers the SealedOpening trade module and a preset that uses it on a
// developer-owned OpenFour Registry, creates a token with that preset, and
// shows the whole mechanism against the real Core:
//   - nobody can buy the new token directly;
//   - a Shoal round opened by someone other than the named opener cannot buy;
//   - the opener's round buys, at one price for every ticket;
//   - after that the token is open to everyone.
//
//   RPC=...  REGISTRY=0x...  DEPLOYER_KEY_FILE=/path/outside/the/repo
//   [SHOAL=0x...]      an existing Shoal; a new one is deployed if not given
//   [BASE_PRESET=...]  the bonding preset to start from; the first one on the Registry if not given
//   [SALE_SECONDS=45]  how long each round sells tickets
//   [OUT=file.json]    where to write the addresses
//
// The caller must be the Registry's owner, which on a set made with OpenFour's
// fork-deploy kit is its deployer. It is not for BNB Chain itself: there
// OpenFour registers modules after its own review.
import fs from 'node:fs'
import {
  createPublicClient,
  createWalletClient,
  decodeErrorResult,
  encodeAbiParameters,
  encodePacked,
  formatEther,
  formatUnits,
  http,
  isAddress,
  keccak256,
  parseAbi,
  parseEther,
  parseUnits,
  toBytes,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'
import { artifact, deployShoal } from './lib/deploy.js'

const need = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`Set ${name}.`)
  return v
}
const RPC = need('RPC')
const REGISTRY = need('REGISTRY') as Address
if (!isAddress(REGISTRY)) throw new Error('REGISTRY must be an address.')
const SALE = BigInt(process.env.SALE_SECONDS ?? 45)
const TICKET = parseEther('0.0005')

const chainId = await createPublicClient({ transport: http(RPC) }).getChainId()
if (chainId === 56) throw new Error('Not on BNB Chain itself: OpenFour registers modules there.')
const chain = { ...bsc, id: chainId, rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const walletOf = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(RPC) })
const opener = walletOf(fs.readFileSync(need('DEPLOYER_KEY_FILE'), 'utf8').trim() as Hex)
const me = opener.account.address
// Someone else, who tries to get in first. A new key that holds a little coin for the attempt.
const stranger = walletOf(generatePrivateKey())
const start = await publicClient.getBalance({ address: me })

let failed = 0
const check = (what: string, ok: boolean, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`)
}
const mined = async (hash: Hex) => {
  const r = await publicClient.waitForTransactionReceipt({ hash })
  if (r.status !== 'success') throw new Error(`Transaction ${hash} failed.`)
  return r
}

const registryAbi = parseAbi([
  'struct Meta { bytes32 moduleId; string version; string name; string description; address author; uint16 feeShareBps; }',
  'struct Preset { uint256 id; string name; string description; string version; bool active; bool createEnabled; address validator; bytes32 tokenModuleId; bytes32 vaultModuleId; bytes32 curveModuleId; bytes32 tradeModuleId; bytes32 migrateModuleId; bytes32 tokenImplId; bytes32 customDataId; address author; }',
  'function owner() view returns (address)',
  'function openFourCore() view returns (address)',
  'function getPresetIds() view returns (uint256[])',
  'function getPreset(uint256 presetId) view returns (Preset)',
  'function upsertModule(bytes32 moduleKey, address implementation, uint8 kind, Meta metadata, bool active)',
  'function upsertPreset(Preset preset)',
])
const coreAbi = parseAbi([
  'function createToken(bytes createArgs, bytes signature) payable returns (address)',
  'function buy(address token, uint256 amount, uint256 maxPayAmount, uint256 options, bytes proof) payable',
  'function buyByBudget(address token, uint256 maxPayAmount, uint256 minAmountOut, uint256 options, bytes proof) payable',
  'function wrappedNative() view returns (address)',
  'error SealedUntilTheOpeningRound(uint64 sealedUntil)',
  'error CoreErrBudgetNotExecutable()',
  'error CoreErrTradeRejected()',
])
const moduleAbi = parseAbi([
  'function sealedUntil() view returns (uint64)',
  'function opener() view returns (address)',
  'function shoal() view returns (address)',
  'function descriptor() view returns (bytes8 tagId, string tag, string version)',
])

/// The name of the error a call fails with, read from the revert data wherever viem put it.
function errorName(e: unknown): string {
  let at = e as { data?: unknown; cause?: unknown; shortMessage?: string; message?: string } | undefined
  let text = ''
  while (at) {
    text ||= at.shortMessage ?? ''
    const data = typeof at.data === 'string' ? at.data : (at.data as { data?: string } | undefined)?.data
    if (typeof data === 'string' && data.startsWith('0x') && data.length >= 10) {
      try {
        return decodeErrorResult({ abi: [...coreAbi, ...sdk.shoalAbi], data: data as Hex }).errorName
      } catch {
        return data.slice(0, 10)
      }
    }
    const named = (at.data as { errorName?: string } | undefined)?.errorName
    if (named) return named
    at = at.cause as typeof at
  }
  return text || String((e as Error).message).slice(0, 120)
}

if ((await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'owner' })).toLowerCase() !== me.toLowerCase()) {
  throw new Error('The deployer does not own this Registry.')
}
const core = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'openFourCore' })

// --- Shoal
let shoal = process.env.SHOAL as Address | undefined
if (!shoal) {
  const d = await deployShoal(publicClient, opener, REGISTRY)
  shoal = d.shoal
  console.log(`Shoal ${shoal}, verifier ${d.verifier}`)
}

// --- the module and its preset
const a = artifact('SealedOpening')
const implementation = (await mined(await opener.deployContract({ abi: a.abi, bytecode: a.bytecode.object as Hex, account: opener.account, chain } as never)))
  .contractAddress as Address
const TAG = 'module.trade.shoal_sealed_opening'
const moduleKey = keccak256(toBytes(TAG))
await mined(
  await opener.writeContract({
    address: REGISTRY,
    abi: registryAbi,
    functionName: 'upsertModule',
    args: [
      moduleKey,
      implementation,
      3,
      {
        moduleId: moduleKey,
        version: '1.0.0',
        name: 'SealedOpening',
        description: 'The first buy of the launch is a Shoal round; nobody buys before it.',
        author: me,
        feeShareBps: 0,
      },
      true,
    ],
  }),
)
const ids = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'getPresetIds' })
const baseId = process.env.BASE_PRESET ? BigInt(process.env.BASE_PRESET) : ids[0]
if (baseId === undefined) throw new Error('The Registry has no preset to start from.')
const base = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'getPreset', args: [baseId] })
const presetId = BigInt(keccak256(toBytes('shoal.sealed_opening.v1'))) % 10n ** 12n
await mined(
  await opener.writeContract({
    address: REGISTRY,
    abi: registryAbi,
    functionName: 'upsertPreset',
    args: [
      {
        ...base,
        id: presetId,
        name: 'Shoal sealed opening',
        description: 'A bonding-curve launch that stays shut until a Shoal round has made the first buy.',
        version: '1.0.0',
        active: true,
        createEnabled: true,
        tradeModuleId: moduleKey,
        author: me,
      },
    ],
  }),
)
console.log(`module ${implementation}\npreset ${presetId} (from ${base.name}, ${baseId})`)

// --- a token made with the preset
const SEALED_FOR = 3600n
const tradeParams = encodeAbiParameters([{ type: 'tuple', components: [{ type: 'address' }, { type: 'address' }, { type: 'uint64' }] }], [[shoal, me, SEALED_FOR]])
const wbnb = await publicClient.readContract({ address: core, abi: coreAbi, functionName: 'wrappedNative' })
const createArgs = encodeAbiParameters(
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
      requestId: BigInt(Date.now()),
      presetId,
      validTimestamp: (await publicClient.getBlock()).timestamp + 3600n,
      createFee: 0n,
      presaleQuote: 0n,
      antiSniperEnabled: false,
      partner: zeroAddress,
      initParams: {
        name: process.env.TOKEN_NAME ?? 'Tide',
        symbol: process.env.TOKEN_SYMBOL ?? 'TIDE',
        tokenUri: '',
        maxSupply: parseUnits('10000000000', 18),
        saleAmount: parseUnits('8000000000', 18),
        raiseAmount: parseUnits(process.env.RAISE_AMOUNT ?? '30', 18),
        quoteAsset: wbnb,
        tokenSalt: zeroHash,
        tokenParams: '0x',
        vaultParams: '0x',
        curveParams: '0x',
        tradeParams,
        migrateParams: '0x',
        customDataParams: '0x',
      },
    },
  ],
)
// OpenFour's Core takes a creation signed by its signer, which on a developer-owned set is the deployer.
const signature = await opener.signMessage({
  message: { raw: keccak256(encodePacked(['string', 'uint256', 'address', 'bytes32'], ['createOpenFourToken', BigInt(chainId), me, keccak256(createArgs)])) },
})
const created = await publicClient.simulateContract({ address: core, abi: coreAbi, functionName: 'createToken', args: [createArgs, signature], account: opener.account })
const token = created.result
await mined(await opener.writeContract(created.request as never))
const info = await sdk.readOpenFourToken(publicClient, REGISTRY, token)
const tradeModule = (await publicClient.readContract({ address: core, abi: sdk.coreAbi, functionName: 'tokens', args: [token] }))[12] as Address
const tag = (await publicClient.readContract({ address: tradeModule, abi: moduleAbi, functionName: 'descriptor' }))[1]
console.log(`token ${token}, trade module ${tradeModule}`)
check('The token is on OpenFour, trading, with the sealed-opening module', info.exists && info.tradable && tag === TAG, tag)
check(
  'The module names this Shoal and this opener',
  (await publicClient.readContract({ address: tradeModule, abi: moduleAbi, functionName: 'shoal' })).toLowerCase() === shoal.toLowerCase() &&
    (await publicClient.readContract({ address: tradeModule, abi: moduleAbi, functionName: 'opener' })).toLowerCase() === me.toLowerCase(),
)

// --- nobody buys directly
// The Core refuses a buy of an exact amount because the module rejects the
// trade, and a buy by budget because it finds nothing it may execute.
const AMOUNT = parseUnits('1000', 18)
const failure = (call: Promise<unknown>) =>
  call.then(
    () => 'allowed',
    (e: unknown) => errorName(e),
  )
const direct = async (account: Address) => {
  const exact = await failure(publicClient.simulateContract({ address: core, abi: coreAbi, functionName: 'buy', args: [token, AMOUNT, TICKET, 0n, '0x'], value: TICKET, account }))
  const budget = await failure(
    publicClient.simulateContract({ address: core, abi: coreAbi, functionName: 'buyByBudget', args: [token, TICKET, 0n, 0n, '0x'], value: TICKET, account }),
  )
  return `${exact}, ${budget}`
}
const SEALED = 'CoreErrTradeRejected, CoreErrBudgetNotExecutable'
await mined(await opener.sendTransaction({ to: stranger.account.address, value: TICKET * 2n + parseEther('0.003') }))
check('A stranger cannot buy the new token', (await direct(stranger.account.address)) === SEALED, await direct(stranger.account.address))
check('Nor can the opener, from a wallet', (await direct(me)) === SEALED)

// --- two rounds: one by a stranger, one by the opener
const now = (await publicClient.getBlock()).timestamp
const terms = { token, ticketSize: TICKET, minTokensPerTicket: 1n, minTickets: 2, maxTickets: 16, commitEnd: now + SALE, executeEnd: now + SALE + 3600n }
const theirs = { publicClient, wallet: stranger, shoal }
const ours = { publicClient, wallet: opener, shoal }
const sneak = await sdk.createRound(theirs, terms)
const round = await sdk.createRound(ours, terms)
const commitments = (ctxChain: bigint, id: bigint, n: number) => {
  const vault = sdk.randomVault(Number(ctxChain), shoal)
  return sdk.nextCommitments(vault, id, [], n)
}
await sdk.buyTickets(theirs, sneak.id, commitments(BigInt(chainId), sneak.id, 2), TICKET)
await sdk.buyTickets(ours, round.id, commitments(BigInt(chainId), round.id, 3), TICKET)
console.log(`rounds ${sneak.id} (a stranger's) and ${round.id} (the opener's); waiting for the sale to close`)
for (;;) {
  if ((await publicClient.getBlock()).timestamp > terms.commitEnd) break
  await new Promise((r) => setTimeout(r, 3000))
}

const sneaked = await sdk.execute(theirs, sneak.id).then(
  () => 'bought',
  (e: unknown) => errorName(e),
)
check("A stranger's round on Shoal cannot make the first buy", sneaked !== 'bought', sneaked)
check('The token is still sealed after that attempt', (await direct(stranger.account.address)) === SEALED)

const hash = await sdk.execute(ours, round.id)
const bought = await sdk.readRound(publicClient, shoal, round.id)
check("The opener's round makes the first buy", bought.state === 'Bought' && bought.tokensPerTicket > 0n, `${formatUnits(bought.tokensPerTicket, 18)} per ticket, ${hash}`)
check('Shoal is no longer in the middle of a buy', (await publicClient.readContract({ address: shoal, abi: sdk.shoalAbi, functionName: 'buying' })) === 0n)
check('After it the token is open to everyone', (await direct(stranger.account.address)) === 'allowed, allowed', await direct(stranger.account.address))

const out = {
  chainId,
  registry: REGISTRY,
  shoal,
  module: implementation,
  moduleKey,
  presetId: presetId.toString(),
  token,
  tradeModule,
  round: round.id.toString(),
  strangerRound: sneak.id.toString(),
  firstBuy: hash,
}
if (process.env.OUT) fs.writeFileSync(process.env.OUT, `${JSON.stringify(out, null, 2)}\n`)
console.log(JSON.stringify(out, null, 2))
console.log(`spent ${formatEther(start - (await publicClient.getBalance({ address: me })))}`)
console.log(failed === 0 ? 'all checks passed' : `${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
