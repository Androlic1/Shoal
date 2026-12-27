// Deploys Shoal to a public network and, for a test network, sets up what the
// site's live demo needs: three demo wallets and a relayer with a little coin,
// and a few sample rounds. Writes web/src/deployments/<NETWORK>.json.
//
//   NETWORK=bscTestnet RPC=https://bsc-testnet-rpc.publicnode.com \
//   REGISTRY=0x... TOKEN=0x... DEPLOYER_KEY_FILE=/path/deployer.secret \
//   DEMO_KEYS_FILE=/path/demo.json  npx tsx scripts/deploy.ts
//
// Run it again with SHOAL=0x... to keep the deployed contract and only top up
// the demo wallets and write the file.
//
// Rosters, the contract a sealed launch can be bound to a roster on, is deployed
// with a new Shoal, and beside a kept one if the file names none yet; ROSTERS=0x...
// keeps one that is already deployed. The SealedOpening module that reads it, and
// its preset, are registered by scripts/sealed-launch.ts, which takes the address
// from the file.
//
// The demo keys are published in the site on purpose, and only on a test
// network: this script refuses to make them on a network whose coin is real.
import fs from 'node:fs'
import { createPublicClient, createWalletClient, formatEther, http, isAddress, parseEther, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'
import { deployRosters, deployShoal } from './lib/deploy.js'

const need = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`Set ${name}.`)
  return v
}
const NETWORK = need('NETWORK')
const RPC = need('RPC')
const REGISTRY = need('REGISTRY') as Address
const TOKEN = need('TOKEN') as Address
if (!isAddress(REGISTRY) || !isAddress(TOKEN)) throw new Error('REGISTRY and TOKEN must be addresses.')
const path = new URL(`../web/src/deployments/${NETWORK}.json`, import.meta.url)
const file = JSON.parse(fs.readFileSync(path, 'utf8')) as Record<string, unknown> & { chainId: number; test: boolean }

const deployerKey = fs.readFileSync(need('DEPLOYER_KEY_FILE'), 'utf8').trim() as Hex
const chainId = await createPublicClient({ transport: http(RPC) }).getChainId()
if (chainId !== file.chainId) throw new Error(`The node is chain ${chainId}; ${NETWORK} is chain ${file.chainId}.`)
const chain = { ...bsc, id: chainId, rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const walletOf = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(RPC) })
const deployer = walletOf(deployerKey)
const me = deployer.account.address
const start = await publicClient.getBalance({ address: me })
console.log(`deployer ${me} holds ${formatEther(start)}`)

const token = await sdk.readOpenFourToken(publicClient, REGISTRY, TOKEN)
if (!token.exists || !token.tradable || !token.nativeQuoted) throw new Error('TOKEN is not an OpenFour token that is trading and priced in the native coin.')

let shoal = process.env.SHOAL as Address | undefined
let verifier = (process.env.VERIFIER ?? file.verifier) as Address
if (!shoal) {
  const d = await deployShoal(publicClient, deployer, REGISTRY)
  shoal = d.shoal
  verifier = d.verifier
  console.log(`verifier ${verifier}\nShoal ${shoal} at block ${d.block}`)
}
// A kept Shoal keeps the Rosters the file names for it; a new one gets its own.
let rosters = (process.env.ROSTERS ?? (process.env.SHOAL ? file.rosters : undefined)) as Address | undefined
if (rosters !== undefined && !isAddress(rosters)) throw new Error('ROSTERS must be an address.')
if (!rosters) {
  rosters = await deployRosters(publicClient, deployer)
  console.log(`Rosters ${rosters}`)
}

let demo: { relayerKey: Hex; wallets: Hex[]; feeBps: number; gift: string } | null = null
if (process.env.DEMO_KEYS_FILE) {
  if (!file.test) throw new Error('Demo keys are public. They are for test networks only.')
  const demoPath = process.env.DEMO_KEYS_FILE
  if (!fs.existsSync(demoPath)) {
    fs.writeFileSync(demoPath, JSON.stringify({ relayerKey: generatePrivateKey(), wallets: [generatePrivateKey(), generatePrivateKey(), generatePrivateKey()] }, null, 2), {
      mode: 0o600,
    })
  }
  const keys = JSON.parse(fs.readFileSync(demoPath, 'utf8')) as { relayerKey: Hex; wallets: Hex[] }
  demo = { ...keys, feeBps: 100, gift: '20000000000000' }

  // Top every demo account up to its level.
  const level = { wallet: parseEther(process.env.WALLET_COIN ?? '0.04'), relayer: parseEther(process.env.RELAYER_COIN ?? '0.02') }
  const send = async (to: Address, want: bigint) => {
    const has = await publicClient.getBalance({ address: to })
    if (has >= (want * 3n) / 4n) return
    const hash = await deployer.sendTransaction({ to, value: want - has })
    await publicClient.waitForTransactionReceipt({ hash })
    console.log(`topped up ${to} to ${formatEther(want)}`)
  }
  for (const k of keys.wallets) await send(privateKeyToAccount(k).address, level.wallet)
  await send(privateKeyToAccount(keys.relayerKey).address, level.relayer)

  if (process.env.SEED === 'force' || (process.env.SEED !== '0' && (await sdk.readRoundCount(publicClient, shoal)) === 0n)) {
    const SIZE = parseEther('0.0005')
    const ctx = (k: Hex) => ({ publicClient, wallet: walletOf(k), shoal: shoal! })
    const vaultOf = async (k: Hex) => sdk.vaultFromSignature(await walletOf(k).signMessage({ message: sdk.vaultMessage(chainId, shoal!) }), chainId, shoal!)
    const one = await sdk.estimateBuy(publicClient, REGISTRY, TOKEN, SIZE, shoal)
    const fair = one ? (one * 80n) / 100n : 1n
    const now = async () => (await publicClient.getBlock()).timestamp
    const open = async (minTickets: number, commit: bigint) => {
      const t = await now()
      return (
        await sdk.createRound(ctx(deployerKey), {
          token: TOKEN,
          ticketSize: SIZE,
          minTokensPerTicket: fair,
          minTickets,
          maxTickets: 200,
          commitEnd: t + commit,
          executeEnd: t + commit + 7n * 86_400n,
        })
      ).id
    }
    const buy = async (id: bigint, k: Hex, count: number) => {
      const tickets = await sdk.readTickets(publicClient, shoal!, id)
      await sdk.buyTickets(ctx(k), id, sdk.nextCommitments(await vaultOf(k), id, tickets, count), SIZE)
    }
    const [w1, w2, w3] = keys.wallets as [Hex, Hex, Hex]
    // A round that buys, one that fails, and one left open for visitors.
    const bought = await open(2, 90n)
    const failed = await open(50, 90n)
    await buy(bought, w1, 3)
    await buy(bought, w2, 2)
    await buy(bought, w3, 4)
    await buy(failed, w1, 2)
    const end = (await sdk.readRound(publicClient, shoal, bought)).commitEnd
    while ((await now()) <= end) await new Promise((r) => setTimeout(r, 3_000))
    await sdk.execute(ctx(deployerKey), bought)
    const live = await open(3, 30n * 86_400n)
    await buy(live, w2, 2)
    await buy(live, w3, 1)
    console.log(`rounds: bought ${bought}, failed ${failed}, open ${live}`)
  }
}

const { rosters: _before, ...rest } = file
const out = {
  ...rest,
  registry: REGISTRY,
  verifier,
  shoal,
  rosters,
  tokens: [{ address: TOKEN, note: `${token.symbol}, a test token on OpenFour` }, ...(JSON.parse(process.env.MORE_TOKENS ?? '[]') as { address: Address; note: string }[])],
  relayerUrl: process.env.RELAYER_URL ?? '',
  demo,
}
fs.writeFileSync(path, JSON.stringify(out, null, 2) + '\n')
const end = await publicClient.getBalance({ address: me })
console.log(`wrote web/src/deployments/${NETWORK}.json; spent ${formatEther(start - end)}, ${formatEther(end)} left`)
process.exit(0)
