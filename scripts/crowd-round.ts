// A round with a crowd, on a test network, against the deployed contract:
// two dozen new wallets take one to three tickets each and the round buys.
// Run again with CLAIM=<round> at least an hour later and half of the wallets
// claim one ticket each to a new address through a relayer; the rest stay
// unclaimed. Then the observer is run over the round.
//
//   RPC=...  DEPLOYER_KEY_FILE=/path/outside/the/repo  CROWD_FILE=/path/outside/the/repo
//   [WALLETS=24] [NETWORK=bscTestnet] [CLAIM=<round id>] [OUT=file.json]
// The crowd's keys are test-network keys, kept in CROWD_FILE between the two runs.
import fs from 'node:fs'
import { createPublicClient, createWalletClient, formatEther, http, parseEther, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'

const need = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`Set ${name}.`)
  return v
}
const RPC = need('RPC')
const NETWORK = process.env.NETWORK ?? 'bscTestnet'
const CROWD_FILE = need('CROWD_FILE')
const WALLETS = Number(process.env.WALLETS ?? 24)
const net = JSON.parse(fs.readFileSync(new URL(`../web/src/deployments/${NETWORK}.json`, import.meta.url), 'utf8')) as {
  chainId: number
  test: boolean
  shoal: Address
  registry: Address
  tokens: { address: Address }[]
}
if (!net.test) throw new Error('This is for test networks only.')
const chain = { ...bsc, id: net.chainId, rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const walletOf = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(RPC) })
const ctx = (k: Hex) => ({ publicClient, wallet: walletOf(k), shoal: net.shoal })
const deployerKey = fs.readFileSync(need('DEPLOYER_KEY_FILE'), 'utf8').trim() as Hex
const deployer = walletOf(deployerKey)
const TOKEN = net.tokens[0]!.address
const SIZE = parseEther('0.000005')
const ARTIFACTS = { base: new URL('../web/public/artifacts', import.meta.url).pathname }
let failed = 0
const check = (what: string, ok: boolean, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`)
}
const now = async () => (await publicClient.getBlock()).timestamp
const vaultOf = async (k: Hex) => sdk.vaultFromSignature(await walletOf(k).signMessage({ message: sdk.vaultMessage(net.chainId, net.shoal) }), net.chainId, net.shoal)

if (!process.env.CLAIM) {
  const keys = Array.from({ length: WALLETS }, () => generatePrivateKey())
  const t = await now()
  const SALE = BigInt(process.env.SALE_SECONDS ?? 600)
  const made = await sdk.createRound(ctx(deployerKey), {
    token: TOKEN,
    ticketSize: SIZE,
    minTokensPerTicket: 1n,
    minTickets: WALLETS,
    maxTickets: 200,
    commitEnd: t + SALE,
    executeEnd: t + SALE + 86_400n,
    maxPerWallet: 3,
    minWallets: Math.min(20, WALLETS),
  })
  const id = made.id
  fs.writeFileSync(CROWD_FILE, `${JSON.stringify({ round: id.toString(), keys }, null, 2)}\n`, { mode: 0o600 })
  console.log(`round ${id}`)
  // Each wallet gets what its tickets cost and a little for the fee of its one transaction.
  const gasPrice = await publicClient.getGasPrice()
  const took: number[] = []
  let nonce = await publicClient.getTransactionCount({ address: deployer.account.address, blockTag: 'pending' })
  const funding: Hex[] = []
  for (const [i, k] of keys.entries()) {
    const n = 1 + (i % 3)
    took.push(n)
    funding.push(await deployer.sendTransaction({ to: privateKeyToAccount(k).address, value: SIZE * BigInt(n) + gasPrice * (150_000n + 320_000n * BigInt(n)), nonce: nonce++ }))
  }
  for (const h of funding) await publicClient.waitForTransactionReceipt({ hash: h })
  for (const [i, k] of keys.entries()) {
    const v = await vaultOf(k)
    await sdk.buyTickets(ctx(k), id, sdk.nextCommitments(v, id, await sdk.readTickets(publicClient, net.shoal, id), took[i]!), SIZE)
  }
  const total = took.reduce((a, b) => a + b, 0)
  let round = await sdk.readRound(publicClient, net.shoal, id)
  check(`${WALLETS} wallets took ${total} tickets`, round.wallets === WALLETS && round.tickets === total)
  while ((await now()) < round.commitEnd) await new Promise((r) => setTimeout(r, 3000))
  const buy = await sdk.execute(ctx(deployerKey), id)
  round = await sdk.readRound(publicClient, net.shoal, id)
  check('The round buys through OpenFour', round.bought, buy)
  // What is left of the fee money goes back.
  for (const k of keys) {
    const a = privateKeyToAccount(k).address
    const left = (await publicClient.getBalance({ address: a })) - gasPrice * 21_000n
    if (left > 0n) await walletOf(k).sendTransaction({ to: deployer.account.address, value: left, gas: 21_000n, gasPrice })
  }
  console.log(`deployer holds ${formatEther(await publicClient.getBalance({ address: deployer.account.address }))}`)
} else {
  const id = BigInt(process.env.CLAIM)
  const crowd = JSON.parse(fs.readFileSync(CROWD_FILE, 'utf8')) as { round: string; keys: Hex[] }
  if (crowd.round !== id.toString()) throw new Error(`CROWD_FILE holds the keys of round ${crowd.round}.`)
  const round = await sdk.readRound(publicClient, net.shoal, id)
  check('An hour or more has passed since the sale closed', (await now()) - round.commitEnd >= 3600n)
  const tickets = await sdk.readTickets(publicClient, net.shoal, id)
  const me = deployer.account.address
  const relayCtx = { publicClient, wallet: deployer, shoal: net.shoal, registry: net.registry, chainId: net.chainId, feeBps: 100, gift: 0n, coverGas: false }
  const quote = await sdk.quoteSpend({ ...relayCtx, relayer: me }, round, 'claim', false)
  let claimed = 0
  for (const [i, k] of crowd.keys.entries()) {
    if (i % 2 === 1) continue
    const mine = sdk.findTickets(await vaultOf(k), id, tickets)
    const to = privateKeyToAccount(generatePrivateKey()).address
    const proof = await sdk.proveSpend(
      mine[0]!.identity,
      tickets,
      { chainId: net.chainId, shoal: net.shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: me, ...quote },
      ARTIFACTS,
    )
    await sdk.relay(relayCtx, sdk.relayRequest(net.chainId, net.shoal, id, 'claim', to, me, quote, proof))
    claimed++
  }
  const o = await sdk.observe(publicClient, net.shoal, id)
  check(`${claimed} tickets claimed to new addresses through a relayer`, o.paidOut >= claimed)
  check(
    'The observer ties none of them to a paying wallet',
    o.linked === 0,
    `best guess right ${((o.bestGuess ?? 0) * 100).toFixed(1)}% of the time, ${(100 / o.payers.length).toFixed(1)}% blind`,
  )
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, `${JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`)
  console.log(`deployer holds ${formatEther(await publicClient.getBalance({ address: me }))}`)
}
console.log(failed ? `${failed} FAILED` : 'all checks passed')
process.exit(failed ? 1 : 0)
