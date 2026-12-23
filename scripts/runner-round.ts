// A round with a runner and a wallet floor, on a test network, against the
// deployed contract: three demo wallets take tickets, a stranger's attempt to
// make the buy in the runner's five minutes is refused, and the runner makes
// it. Also opens a round paid in the test dollar and left open for visitors.
//
//   RPC=...  DEPLOYER_KEY_FILE=/path/outside/the/repo  [NETWORK=bscTestnet]
//   [DOLLAR_TOKEN=0x...]  a token priced in the test dollar, for the visitors' round
//   [OUT=file.json]
import fs from 'node:fs'
import { createPublicClient, createWalletClient, formatEther, http, parseEther, parseUnits, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'

const need = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`Set ${name}.`)
  return v
}
const RPC = need('RPC')
const NETWORK = process.env.NETWORK ?? 'bscTestnet'
const net = JSON.parse(fs.readFileSync(new URL(`../web/src/deployments/${NETWORK}.json`, import.meta.url), 'utf8')) as {
  chainId: number
  test: boolean
  shoal: Address
  registry: Address
  tokens: { address: Address }[]
  demo: { relayerKey: Hex; wallets: Hex[] } | null
}
if (!net.test || !net.demo) throw new Error('This uses the published demo keys. It is for test networks only.')
const chain = { ...bsc, id: net.chainId, rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const walletOf = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(RPC) })
const ctx = (k: Hex) => ({ publicClient, wallet: walletOf(k), shoal: net.shoal })
const deployerKey = fs.readFileSync(need('DEPLOYER_KEY_FILE'), 'utf8').trim() as Hex
const runner = privateKeyToAccount(net.demo.relayerKey).address
const TOKEN = net.tokens[0]!.address
const SIZE = parseEther('0.0003')
const SALE = BigInt(process.env.SALE_SECONDS ?? 60)

let failed = 0
const check = (what: string, ok: boolean, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`)
}
const now = async () => (await publicClient.getBlock()).timestamp

const one = await sdk.estimateBuy(publicClient, net.registry, TOKEN, SIZE, net.shoal)
const t = await now()
const made = await sdk.createRound(ctx(deployerKey), {
  token: TOKEN,
  ticketSize: SIZE,
  minTokensPerTicket: one ? (one * 90n) / 100n : 1n,
  minTickets: 3,
  maxTickets: 20,
  commitEnd: t + SALE,
  executeEnd: t + SALE + 3600n,
  maxPerWallet: 2,
  minWallets: 3,
  runner,
})
const id = made.id
const round = await sdk.readRound(publicClient, net.shoal, id)
check(
  'The round needs three wallets, caps each at two tickets and names its runner',
  round.minWallets === 3 && round.maxPerWallet === 2 && round.runner?.toLowerCase() === runner.toLowerCase(),
  `round ${id}`,
)

const loose = await sdk
  .createRound(ctx(deployerKey), {
    token: TOKEN,
    ticketSize: SIZE,
    minTokensPerTicket: 1n,
    minTickets: 3,
    maxTickets: 20,
    commitEnd: t + SALE,
    executeEnd: t + SALE + 3600n,
    minWallets: 3,
  })
  .then(
    () => 'accepted',
    (e: Error) => e.message,
  )
check('A round with a wallet floor and no cap per wallet is refused', /BadTicketCount/.test(loose))

const buys: Hex[] = []
for (const k of net.demo.wallets) {
  const w = walletOf(k)
  const v = sdk.vaultFromSignature(await w.signMessage({ message: sdk.vaultMessage(net.chainId, net.shoal) }), net.chainId, net.shoal)
  buys.push(await sdk.buyTickets(ctx(k), id, sdk.nextCommitments(v, id, await sdk.readTickets(publicClient, net.shoal, id), 1), SIZE))
}
check('Three wallets took a ticket each', (await sdk.readRound(publicClient, net.shoal, id)).wallets === 3)

while ((await now()) < round.commitEnd) await new Promise((r) => setTimeout(r, 3000))
const stranger = await sdk.execute(ctx(net.demo.wallets[0]!), id).then(
  () => 'went through',
  (e: Error) => e.message,
)
check("A stranger cannot make the buy in the runner's five minutes", /RunnerOnly/.test(stranger), stranger.split('\n')[0]!.slice(0, 60))
const buy = await sdk.execute(ctx(net.demo.relayerKey), id)
const after = await sdk.readRound(publicClient, net.shoal, id)
check('The runner makes the buy', after.bought && after.tokensPerTicket >= round.minTokensPerTicket, buy)

// A round paid in the test dollar, left open for visitors.
let visitors: string | null = null
if (process.env.DOLLAR_TOKEN) {
  const priced = process.env.DOLLAR_TOKEN as Address
  const DOLLARS = parseUnits('5', 18)
  const quote = await sdk.estimateBuy(publicClient, net.registry, priced, DOLLARS, net.shoal)
  const t2 = await now()
  const open = await sdk.createRound(ctx(deployerKey), {
    token: priced,
    ticketSize: DOLLARS,
    minTokensPerTicket: quote ? (quote * 80n) / 100n : 1n,
    minTickets: 2,
    maxTickets: 200,
    commitEnd: t2 + 30n * 86_400n,
    executeEnd: t2 + 30n * 86_400n + 3600n,
    maxPerWallet: 5,
  })
  visitors = open.id.toString()
  check('A round in test dollars is open for visitors', (await sdk.readRound(publicClient, net.shoal, open.id)).state === 'Open', `round ${visitors}`)
}

const out = { chainId: net.chainId, shoal: net.shoal, round: id.toString(), created: made.hash, ticketBuys: buys, buy, visitors }
if (process.env.OUT) fs.writeFileSync(process.env.OUT, `${JSON.stringify(out, null, 2)}\n`)
console.log(JSON.stringify(out, null, 2))
console.log(`deployer holds ${formatEther(await publicClient.getBalance({ address: privateKeyToAccount(deployerKey).address }))}`)
console.log(failed ? `${failed} FAILED` : 'all checks passed')
process.exit(failed ? 1 : 0)
