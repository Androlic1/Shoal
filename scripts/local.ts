// Sets up a local copy of BNB Chain for the web app: deploys Shoal against the
// live OpenFour, funds demo wallets, opens a few rounds in different states and on different terms,
// and writes web/src/deployments/local.generated.json.
//   anvil --fork-url <bsc rpc> --port 8547 --block-time 1
//   TOKEN=0x... npx tsx scripts/local.ts
import fs from 'node:fs'
import { createPublicClient, createTestClient, createWalletClient, http, keccak256, parseAbi, parseEther, parseUnits, toBytes, toHex, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'
import { artifact, deployShoal, link } from './lib/deploy.js'
import { launchToken } from './lib/openfour.js'

const RPC = process.env.RPC ?? 'http://127.0.0.1:8547'
const TOKEN = process.env.TOKEN as Address
const REGISTRY = (process.env.REGISTRY ?? '0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94') as Address
if (!TOKEN) throw new Error('Set TOKEN to an OpenFour token that is trading.')

// The chain is whatever the node says it is: BNB Chain, its testnet, or a local copy of either.
const chain = { ...bsc, id: await createPublicClient({ transport: http(RPC) }).getChainId(), rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const test = createTestClient({ chain, transport: http(RPC), mode: 'anvil' })
// Keys for this local chain only, the same on every run.
const key = (name: string): Hex => keccak256(toHex(`shoal-local-${name}`))
const walletOf = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(RPC) })
// `signer` is the key the Core of this copy takes token creations from. It is published with the demo keys, so that the site can create a token here.
const keys = { deployer: key('deployer'), relayer: key('relayer'), signer: key('signer'), demo: [key('demo-1'), key('demo-2'), key('demo-3')] }
for (const k of [keys.deployer, keys.relayer, ...keys.demo]) {
  await test.setBalance({ address: privateKeyToAccount(k).address, value: parseEther('5') })
}

const deployer = walletOf(keys.deployer)
const d = await deployShoal(publicClient, deployer, REGISTRY)
const chainId = await publicClient.getChainId()
const shoal = d.shoal
const ctx = (k: Hex) => ({ publicClient, wallet: walletOf(k), shoal })
const vaultOf = async (k: Hex) => sdk.vaultFromSignature(await walletOf(k).signMessage({ message: sdk.vaultMessage(chainId, shoal) }), chainId, shoal)
const SIZE = parseEther('0.002')
const now = async () => (await publicClient.getBlock()).timestamp

// A price limit a real opener would set: a fifth under OpenFour's price for one ticket.
const one = await sdk.estimateBuy(publicClient, REGISTRY, TOKEN, SIZE, shoal)
const fair = one ? (one * 80n) / 100n : 1n

const open = async (minTickets: number, commit: bigint, limit = fair) => {
  const t = await now()
  return (
    await sdk.createRound(ctx(keys.deployer), {
      token: TOKEN,
      ticketSize: SIZE,
      minTokensPerTicket: limit,
      minTickets,
      maxTickets: 200,
      commitEnd: t + commit,
      executeEnd: t + commit + 3600n,
    })
  ).id
}
const buy = async (id: bigint, k: Hex, count: number) => {
  const tickets = await sdk.readTickets(publicClient, shoal, id)
  await sdk.buyTickets(ctx(k), id, sdk.nextCommitments(await vaultOf(k), id, tickets, count), SIZE)
}

if (process.env.SEED !== '0') {
  const bought = await open(2, 40n)
  const failed = await open(50, 40n)
  const ready = await open(2, 40n)
  await buy(bought, keys.demo[0]!, 3)
  await buy(bought, keys.demo[1]!, 2)
  await buy(bought, keys.demo[2]!, 4)
  await buy(failed, keys.demo[0]!, 2)
  await buy(ready, keys.demo[0]!, 2)
  await buy(ready, keys.demo[1]!, 3)
  await test.increaseTime({ seconds: 45 })
  await test.mine({ blocks: 1 })
  await sdk.execute(ctx(keys.deployer), bought)
  // Three claims in the bought round before anyone opens the site: the third demo wallet sends three of its four
  // tickets to new addresses through the relayer, each with a gift of coin. The addresses then do nothing.
  {
    const relayer = privateKeyToAccount(keys.relayer).address
    const relayCtx = { publicClient, wallet: walletOf(keys.relayer), shoal, registry: REGISTRY, chainId, feeBps: 100, gift: 20_000_000_000_000n, coverGas: false }
    const round = await sdk.readRound(publicClient, shoal, bought)
    const all = await sdk.readTickets(publicClient, shoal, bought)
    const held = sdk.findTickets(await vaultOf(keys.demo[2]!), bought, all)
    const quote = await sdk.quoteSpend({ ...relayCtx, relayer }, round, 'claim', true)
    for (const t of held.slice(0, 3)) {
      const to = privateKeyToAccount(keccak256(toHex(`shoal-local-receiver-${t.n}`))).address
      const proof = await sdk.proveSpend(
        t.identity,
        all,
        { chainId, shoal, round: bought, action: sdk.ACTION_CLAIM, to, relayer, ...quote },
        { base: new URL('../web/public/artifacts', import.meta.url).pathname },
      )
      await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, bought, 'claim', to, relayer, quote, proof))
    }
  }
  const live = await open(3, 1800n)
  await buy(live, keys.demo[1]!, 2)
  await buy(live, keys.demo[2]!, 1)
  console.log(`rounds: bought ${bought}, failed ${failed}, ready ${ready}, open ${live}`)
}

const tokens = [{ address: TOKEN, note: 'A token trading on OpenFour' }]
// On this private copy the Core is told to accept creations signed by a local key, and the Registry is given the
// SealedOpening module with a preset that uses it: the live token's own preset with the trade slot changed, so that
// the amounts of that token are ones its validator accepts. On BNB Chain itself both are OpenFour's to do.
const adminAbi = parseAbi([
  'struct Meta { bytes32 moduleId; string version; string name; string description; address author; uint16 feeShareBps; }',
  'struct Preset { uint256 id; string name; string description; string version; bool active; bool createEnabled; address validator; bytes32 tokenModuleId; bytes32 vaultModuleId; bytes32 curveModuleId; bytes32 tradeModuleId; bytes32 migrateModuleId; bytes32 tokenImplId; bytes32 customDataId; address author; }',
  'function owner() view returns (address)',
  'function setSigner(address signer)',
  'function openFourCore() view returns (address)',
  'function getPreset(uint256 presetId) view returns (Preset)',
  'function upsertModule(bytes32 moduleKey, address implementation, uint8 kind, Meta metadata, bool active)',
  'function upsertPreset(Preset preset)',
])
const core = await publicClient.readContract({ address: REGISTRY, abi: adminAbi, functionName: 'openFourCore' })
/// Sends calls as the owner of an OpenFour contract, which on this copy anyone may stand in for.
const asOwnerOf = async (target: Address, send: (owner: ReturnType<typeof createWalletClient>) => Promise<Hex>) => {
  const owner = await publicClient.readContract({ address: target, abi: adminAbi, functionName: 'owner' })
  await test.setBalance({ address: owner, value: parseEther('1') })
  await test.impersonateAccount({ address: owner })
  await publicClient.waitForTransactionReceipt({ hash: await send(createWalletClient({ account: owner, chain, transport: http(RPC) })) })
  await test.stopImpersonatingAccount({ address: owner })
}
const signer = walletOf(keys.signer)
await asOwnerOf(core, (owner) => owner.writeContract({ address: core, abi: adminAbi, functionName: 'setSigner', args: [signer.account.address], account: owner.account!, chain }))
const live = await publicClient.readContract({ address: core, abi: sdk.coreAbi, functionName: 'tokens', args: [TOKEN] })
const sealedPreset = BigInt(keccak256(toBytes('shoal.sealed_opening.v3'))) % 10n ** 12n
{
  const m = artifact('SealedOpening')
  const made = await publicClient.waitForTransactionReceipt({ hash: await deployer.deployContract({ abi: m.abi, bytecode: m.bytecode.object as Hex, args: [shoal] } as never) })
  const moduleKey = keccak256(toBytes(sdk.SEALED_OPENING_TAG))
  const meta = {
    moduleId: moduleKey,
    version: '3.0.0',
    name: 'SealedOpening',
    description: 'The first buy of the launch is a Shoal round.',
    author: deployer.account.address,
    feeShareBps: 0,
  }
  await asOwnerOf(REGISTRY, (owner) =>
    owner.writeContract({
      address: REGISTRY,
      abi: adminAbi,
      functionName: 'upsertModule',
      args: [moduleKey, made.contractAddress as Address, 3, meta, true],
      account: owner.account!,
      chain,
    }),
  )
  const base = await publicClient.readContract({ address: REGISTRY, abi: adminAbi, functionName: 'getPreset', args: [live[2]] })
  const preset = { ...base, id: sealedPreset, name: 'Shoal sealed opening', version: '3.0.0', active: true, createEnabled: true, tradeModuleId: moduleKey }
  await asOwnerOf(REGISTRY, (owner) => owner.writeContract({ address: REGISTRY, abi: adminAbi, functionName: 'upsertPreset', args: [preset], account: owner.account!, chain }))
  console.log(`sealed-opening module ${made.contractAddress}, preset ${sealedPreset}`)
}
// A token priced in a dollar token, as Stock Meme tokens are priced in another
// asset, and an open round for it with a limit of two tickets a wallet.
if (process.env.SEED !== '0') {
  const a = artifact('TestDollar')
  const made = await publicClient.waitForTransactionReceipt({ hash: await deployer.deployContract({ abi: a.abi, bytecode: link(a, {}) } as never) })
  const dollar = made.contractAddress as Address
  const priced = await launchToken(publicClient, deployer, signer, core, {
    presetId: live[2],
    name: 'Kelp',
    symbol: 'KELP',
    maxSupply: live[6],
    saleAmount: live[7],
    raiseAmount: live[8] * 600n,
    quoteAsset: dollar,
  })
  const mintAbi = parseAbi(['function mint(uint256 amount)'])
  // The second demo wallet gets none, so that the site's own button for test dollars has something to do.
  for (const k of [keys.demo[0]!, keys.demo[2]!]) {
    await publicClient.waitForTransactionReceipt({ hash: await walletOf(k).writeContract({ address: dollar, abi: mintAbi, functionName: 'mint', args: [parseUnits('1000', 18)] }) })
  }
  const DOLLARS = parseUnits('5', 18)
  const quote = await sdk.estimateBuy(publicClient, REGISTRY, priced, DOLLARS, shoal)
  const t = await now()
  const { id } = await sdk.createRound(ctx(keys.deployer), {
    token: priced,
    ticketSize: DOLLARS,
    minTokensPerTicket: quote ? (quote * 80n) / 100n : 1n,
    minTickets: 2,
    maxTickets: 200,
    commitEnd: t + 1800n,
    executeEnd: t + 1800n + 3600n,
    maxPerWallet: 2,
    minWallets: 2,
  })
  await sdk.buyTickets(ctx(keys.demo[2]!), id, sdk.nextCommitments(await vaultOf(keys.demo[2]!), id, [], 1), DOLLARS, dollar)
  tokens.push({ address: priced, note: 'A token priced in test dollars' })
  console.log(`round ${id}: open, for ${priced}, paid in test dollars ${dollar}`)

  // A round for invited wallets only, opened by the first demo wallet for itself and the third,
  // and a bought round that keeps its shares back for an hour after its buy.
  const terms = { token: TOKEN, ticketSize: SIZE, minTokensPerTicket: fair, minTickets: 2, maxTickets: 200 }
  const t2 = await now()
  const listed = await sdk.createRound(ctx(keys.demo[0]!), {
    ...terms,
    commitEnd: t2 + 1800n,
    executeEnd: t2 + 1800n + 3600n,
    invited: [privateKeyToAccount(keys.demo[0]!).address, privateKeyToAccount(keys.demo[2]!).address],
  })
  const slow = await sdk.createRound(ctx(keys.deployer), { ...terms, commitEnd: t2 + 40n, executeEnd: t2 + 40n + 3600n, claimDelay: 3600 })
  await buy(slow.id, keys.demo[0]!, 2)
  await buy(slow.id, keys.demo[2]!, 1)
  await test.increaseTime({ seconds: 45 })
  await test.mine({ blocks: 1 })
  await sdk.execute(ctx(keys.deployer), slow.id)
  console.log(`round ${listed.id}: open, for invited wallets only; round ${slow.id}: bought, claims open an hour after the buy`)

  // A bought round that pays every share in three parts an hour apart: the first can be claimed, the others later.
  // And an open round by private invitation: the second and third demo wallets hold invitations, the first does not,
  // and the third has already taken a ticket with its own.
  const t3 = await now()
  const parted = await sdk.createRound(ctx(keys.deployer), { ...terms, commitEnd: t3 + 40n, executeEnd: t3 + 40n + 3600n, parts: 3, partInterval: 3600 })
  await buy(parted.id, keys.demo[0]!, 2)
  await buy(parted.id, keys.demo[2]!, 1)
  await test.increaseTime({ seconds: 45 })
  await test.mine({ blocks: 1 })
  await sdk.execute(ctx(keys.deployer), parted.id)
  const t4 = await now()
  const holders = [await vaultOf(keys.demo[1]!), await vaultOf(keys.demo[2]!)]
  const invitedPrivately = await sdk.createRound(ctx(keys.deployer), {
    ...terms,
    commitEnd: t4 + 1800n,
    executeEnd: t4 + 1800n + 3600n,
    maxPerWallet: 3,
    invitations: holders.map((v) => sdk.invitationIdentity(v).commitment),
  })
  {
    const wallet = walletOf(keys.demo[2]!)
    const mine = sdk.nextCommitments(holders[1]!, invitedPrivately.id, [], 1)
    const proof = await sdk.proveInvitation(
      sdk.invitationIdentity(holders[1]!),
      await sdk.readInvitations(publicClient, shoal, invitedPrivately.id),
      { chainId, shoal, round: invitedPrivately.id, wallet: wallet.account.address, commitments: mine },
      { base: new URL('../web/public/artifacts', import.meta.url).pathname },
    )
    await sdk.buyTicketsInvited(ctx(keys.demo[2]!), invitedPrivately.id, mine, proof, SIZE)
  }
  console.log(`round ${parted.id}: bought, shares in three parts an hour apart; round ${invitedPrivately.id}: open, by private invitation`)
}

const file = {
  key: 'local',
  name: 'Local copy of BNB Chain',
  chainId,
  test: true,
  currency: 'BNB',
  rpc: [process.env.PUBLIC_RPC ?? RPC],
  explorer: '',
  registry: REGISTRY,
  verifier: d.verifier,
  shoal,
  tokens,
  sealed: { presetId: sealedPreset.toString(), maxSupply: live[6].toString(), saleAmount: live[7].toString(), raiseAmount: live[8].toString(), signerKey: keys.signer },
  relayerUrl: process.env.RELAYER_URL ?? '',
  demo: { relayerKey: keys.relayer, wallets: keys.demo, feeBps: 100, gift: '20000000000000' },
}
fs.writeFileSync(new URL('../web/src/deployments/local.generated.json', import.meta.url), JSON.stringify(file, null, 2) + '\n')
console.log(`Shoal ${shoal} on chain ${chainId}; wrote web/src/deployments/local.generated.json`)
process.exit(0)
