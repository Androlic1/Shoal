// A round with a crowd, on a test network, against the deployed contract:
// two dozen new wallets take one to three tickets each. The round names a
// runner, a key of its own that is neither the opener nor a buyer, and a
// price limit close to the quote; the runner makes the buy.
// Run again with CLAIM=<round>: the same key runs the relayer service of
// this repository, half of the wallets hand it one claim each to a new
// address and ask it to send at a moment of its choosing within SPREAD
// seconds, and the script waits until all are sent; the rest stay
// unclaimed. Then the observer is run over the round.
//
//   RPC=...  DEPLOYER_KEY_FILE=/path/outside/the/repo  CROWD_FILE=/path/outside/the/repo
//   [WALLETS=24] [NETWORK=bscTestnet] [CLAIM=<round id>] [SPREAD=10800] [OUT=file.json]
// The crowd's and the relayer's keys are test-network keys, kept in CROWD_FILE between the two runs.
import fs from 'node:fs'
import { createPublicClient, createWalletClient, formatEther, http, parseEther, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import { startRelayer } from '../relayer/server.js'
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
  // The relayer and runner: a key that opens nothing and buys no ticket.
  const relayerKey = generatePrivateKey()
  const relayer = privateKeyToAccount(relayerKey).address
  await publicClient.waitForTransactionReceipt({ hash: await deployer.sendTransaction({ to: relayer, value: parseEther(process.env.RELAYER_COIN ?? '0.02') }) })
  const one = await sdk.estimateBuy(publicClient, net.registry, TOKEN, SIZE, net.shoal)
  check('OpenFour quotes the token', one !== null && one > 0n)
  const made = await sdk.createRound(ctx(deployerKey), {
    token: TOKEN,
    ticketSize: SIZE,
    minTokensPerTicket: one ? (one * 90n) / 100n : 1n,
    runner: relayer,
    minTickets: WALLETS,
    maxTickets: 200,
    commitEnd: t + SALE,
    executeEnd: t + SALE + 86_400n,
    maxPerWallet: 3,
    minWallets: Math.min(20, WALLETS),
  })
  const id = made.id
  fs.writeFileSync(CROWD_FILE, `${JSON.stringify({ round: id.toString(), relayerKey, keys }, null, 2)}\n`, { mode: 0o600 })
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
  const buy = await sdk.execute(ctx(relayerKey), id)
  round = await sdk.readRound(publicClient, net.shoal, id)
  check('The runner, which is neither the opener nor a buyer, makes the buy through OpenFour', round.bought, buy)
  // What is left of the fee money goes back.
  for (const k of keys) {
    const a = privateKeyToAccount(k).address
    const left = (await publicClient.getBalance({ address: a })) - gasPrice * 21_000n
    if (left > 0n) await walletOf(k).sendTransaction({ to: deployer.account.address, value: left, gas: 21_000n, gasPrice })
  }
  console.log(`deployer holds ${formatEther(await publicClient.getBalance({ address: deployer.account.address }))}`)
} else {
  const id = BigInt(process.env.CLAIM)
  const crowd = JSON.parse(fs.readFileSync(CROWD_FILE, 'utf8')) as { round: string; relayerKey: Hex; keys: Hex[] }
  if (crowd.round !== id.toString()) throw new Error(`CROWD_FILE holds the keys of round ${crowd.round}.`)
  const SPREAD = Number(process.env.SPREAD ?? 10_800)
  const round = await sdk.readRound(publicClient, net.shoal, id)
  const tickets = await sdk.readTickets(publicClient, net.shoal, id)
  // The relayer of this repository, as a service, holding requests. On a test network its coin is free, so the fee need not cover gas.
  const PORT = Number(process.env.PORT ?? 8797)
  const { server, info } = await startRelayer(
    { rpcUrl: RPC, shoal: net.shoal, registry: net.registry, key: crowd.relayerKey, feeBps: 100, gift: 0n, coverGas: false, origin: '*', perMinute: 600, maxDelay: SPREAD },
    PORT,
  )
  const client = new sdk.RelayerClient(`http://127.0.0.1:${PORT}`)
  check(
    'The relayer is neither the opener nor a paying wallet',
    info.relayer.toLowerCase() !== round.creator.toLowerCase() && info.relayer.toLowerCase() !== deployer.account.address.toLowerCase(),
  )
  const quote = await client.quote(id, 'claim', false)
  const handed: { id: string; by: number }[] = []
  for (const [i, k] of crowd.keys.entries()) {
    if (i % 2 === 1) continue
    const mine = sdk.findTickets(await vaultOf(k), id, tickets)
    const to = privateKeyToAccount(generatePrivateKey()).address
    const proof = await sdk.proveSpend(
      mine[0]!.identity,
      tickets,
      { chainId: net.chainId, shoal: net.shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: info.relayer, ...quote },
      ARTIFACTS,
    )
    handed.push(await client.sendLater(sdk.relayRequest(net.chainId, net.shoal, id, 'claim', to, info.relayer, quote, proof), SPREAD))
  }
  console.log(`${handed.length} claims handed to the relayer, to be sent within ${SPREAD} s`)
  // Wait for the relayer to send them all, at its own moments.
  let states: sdk.Held[] = []
  for (;;) {
    states = await Promise.all(handed.map((h) => client.held(h.id)))
    const waiting = states.filter((x) => x.state === 'waiting').length
    console.log(`${new Date().toISOString()} sent ${states.filter((x) => x.state === 'sent').length}, waiting ${waiting}`)
    if (waiting === 0) break
    await new Promise((r) => setTimeout(r, 120_000))
  }
  for (const x of states) if (x.hash) await publicClient.waitForTransactionReceipt({ hash: x.hash })
  server.close()
  const claimed = states.filter((x) => x.state === 'sent').length
  check(
    'The relayer sent every claim it held',
    claimed === handed.length,
    states
      .filter((x) => x.state === 'dropped')
      .map((x) => x.error)
      .join('; '),
  )
  const o = await sdk.observe(publicClient, net.shoal, id)
  check(`${claimed} tickets claimed to new addresses through the relayer`, o.paidOut >= claimed)
  check(
    'The observer ties none of them to a paying wallet',
    o.linked === 0,
    `best guess right ${((o.bestGuess ?? 0) * 100).toFixed(1)}% of the time, ${(100 / o.payers.length).toFixed(1)}% blind`,
  )
  const kinds = (kind: string) => o.receivers.filter((r) => r.clues.some((c) => c.kind === kind)).length
  console.log(
    `clues: ${kinds('relayer-took-part')} with a relayer that took part, ${kinds('in-a-burst')} in a burst, ${kinds('soon-after-the-buy')} within an hour of the sale closing; payouts came ${o.receivers
      .map((r) => Math.round((r.secondsAfterClose ?? 0) / 60))
      .sort((x, y) => x - y)
      .join(', ')} min after it`,
  )
  check('The relayer took no part in the round', kinds('relayer-took-part') === 0)
  if (process.env.OUT) fs.writeFileSync(process.env.OUT, `${JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`)
  console.log(`deployer holds ${formatEther(await publicClient.getBalance({ address: deployer.account.address }))}`)
}
console.log(failed ? `${failed} FAILED` : 'all checks passed')
process.exit(failed ? 1 : 0)
