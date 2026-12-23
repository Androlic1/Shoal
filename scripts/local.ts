// Sets up a local copy of BNB Chain for the web app: deploys Shoal against the
// live OpenFour, funds demo wallets, opens a few rounds in different states,
// and writes web/src/deployments/local.generated.json.
//   anvil --fork-url <bsc rpc> --port 8547 --block-time 1
//   TOKEN=0x... npx tsx scripts/local.ts
import fs from 'node:fs'
import { createPublicClient, createTestClient, createWalletClient, http, keccak256, parseEther, toHex, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'
import { deployShoal } from './lib/deploy.js'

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
const keys = { deployer: key('deployer'), relayer: key('relayer'), demo: [key('demo-1'), key('demo-2'), key('demo-3')] }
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
  const live = await open(3, 1800n)
  await buy(live, keys.demo[1]!, 2)
  await buy(live, keys.demo[2]!, 1)
  console.log(`rounds: bought ${bought}, failed ${failed}, ready ${ready}, open ${live}`)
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
  tokens: [{ address: TOKEN, note: 'A token trading on OpenFour' }],
  relayerUrl: process.env.RELAYER_URL ?? '',
  demo: { relayerKey: keys.relayer, wallets: keys.demo, feeBps: 100, gift: '20000000000000' },
}
fs.writeFileSync(new URL('../web/src/deployments/local.generated.json', import.meta.url), JSON.stringify(file, null, 2) + '\n')
console.log(`Shoal ${shoal} on chain ${chainId}; wrote web/src/deployments/local.generated.json`)
process.exit(0)
