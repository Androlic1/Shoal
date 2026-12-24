// A relayer that someone hosts, tried over the network on a round that has
// bought: what it says about itself, what it refuses, a claim sent at once
// with a gift of coin, the same claim again, and a claim it holds and sends
// by itself a little later. It spends two unclaimed tickets of the round.
//
//   RPC=...  RELAYER_URL=https://...  ROUND=<round id>  CROWD_FILE=/path/outside/the/repo
//   [NETWORK=bscTestnet] [FROM=1] [OPENER_KEY_FILE=/path/outside/the/repo]  a key with test coin, to try a buy on request
// CROWD_FILE is the file scripts/crowd-round.ts keeps the round's wallets in; FROM is the first wallet to use.
import fs from 'node:fs'
import { createPublicClient, createWalletClient, erc20Abi, http, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'

const need = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`Set ${name}.`)
  return v
}
const RPC = need('RPC')
const URL_ = need('RELAYER_URL').replace(/\/$/, '')
const id = BigInt(need('ROUND'))
const net = JSON.parse(fs.readFileSync(new URL(`../web/src/deployments/${process.env.NETWORK ?? 'bscTestnet'}.json`, import.meta.url), 'utf8')) as {
  chainId: number
  test: boolean
  shoal: Address
  registry: Address
}
if (!net.test) throw new Error('This is for test networks only.')
const crowd = JSON.parse(fs.readFileSync(need('CROWD_FILE'), 'utf8')) as { round: string; keys: Hex[] }
if (crowd.round !== id.toString()) throw new Error(`CROWD_FILE holds the keys of round ${crowd.round}.`)
const chain = { ...bsc, id: net.chainId, rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const ARTIFACTS = { base: new URL('../web/public/artifacts', import.meta.url).pathname }
let failed = 0
const check = (what: string, ok: boolean, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`)
}
const post = async (body: unknown) => {
  const res = await fetch(`${URL_}/relay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  return { status: res.status, body: (await res.json()) as { hash?: Hex; held?: string; by?: number; error?: string } }
}

const client = new sdk.RelayerClient(URL_)
const info = await client.info()
const round = await sdk.readRound(publicClient, net.shoal, id)
const token = round.token
check('It answers for this contract on this chain', info.chainId === net.chainId && info.shoal.toLowerCase() === net.shoal.toLowerCase(), info.relayer)
check('It took no part in the round', info.relayer.toLowerCase() !== round.creator.toLowerCase() && info.relayer.toLowerCase() !== (round.runner ?? '').toLowerCase())
check('It holds requests', (info.maxDelay ?? 0) > 0, `up to ${info.maxDelay} s`)
check('It has coin to pay gas with', (await publicClient.getBalance({ address: info.relayer })) > 0n)

const tickets = await sdk.readTickets(publicClient, net.shoal, id)
const spentBefore = round.spent
// An unclaimed ticket of the next wallet that still has one.
let at = Number(process.env.FROM ?? 1)
const nextTicket = async () => {
  for (; at < crowd.keys.length; at++) {
    const k = crowd.keys[at]!
    const wallet = createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(RPC) })
    const vault = sdk.vaultFromSignature(await wallet.signMessage({ message: sdk.vaultMessage(net.chainId, net.shoal) }), net.chainId, net.shoal)
    for (const t of sdk.findTickets(vault, id, tickets)) {
      const used = await sdk.nullifierUsed(publicClient, net.shoal, id, sdk.spendNullifier(t.identity, net.chainId, net.shoal, id))
      if (used === false) {
        at++
        return t
      }
    }
  }
  throw new Error('No unclaimed ticket is left in CROWD_FILE.')
}
const request = async (wantGift: boolean, relayer: Address = info.relayer) => {
  const quote = await client.quote(id, 'claim', wantGift)
  const to = privateKeyToAccount(generatePrivateKey()).address
  const t = await nextTicket()
  const proof = await sdk.proveSpend(t.identity, tickets, { chainId: net.chainId, shoal: net.shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer, ...quote }, ARTIFACTS)
  return { to, quote, req: sdk.relayRequest(net.chainId, net.shoal, id, 'claim', to, relayer, quote, proof) }
}
const tokens = (a: Address) => publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [a] })

// Refusals that cost nothing.
check('A request that is not JSON is refused', (await fetch(`${URL_}/relay`, { method: 'POST', body: '{' })).status === 400)
check('A request for another chain is refused', (await post({ chainId: 1 })).status === 400)
check('An unknown held request is not found', (await fetch(`${URL_}/held?id=${'0'.repeat(32)}`)).status === 404)
check('Any other path is not found', (await fetch(`${URL_}/key`)).status === 404)

// A claim at once, with a gift of coin for the new address.
const first = await request(true)
check('It will not hold a request for longer than it says', (await post({ ...first.req, within: (info.maxDelay ?? 0) + 1 })).status === 400)
const sent = await post(first.req)
check('A claim is sent at once', sent.status === 200 && !!sent.body.hash, sent.body.hash ?? sent.body.error ?? '')
if (sent.body.hash) await publicClient.waitForTransactionReceipt({ hash: sent.body.hash })
check('The new address holds a share less the fee', (await tokens(first.to)) === round.tokensPerTicket - first.quote.fee)
// With a claim the contract also pays back the ticket's part of what the buy did not spend. A relayer adds coin of its own only
// where a ticket's share is worth more than that coin and its own part; on a round of very small tickets it offers none.
const coin = await publicClient.getBalance({ address: first.to })
if (first.quote.gift > 0n) check('and the coin the relayer added for its own fees', coin === first.quote.gift + round.backPerTicket)
else check('The relayer offered no coin, the tickets of this round being too small, and added none', coin === round.backPerTicket)
const again = await post(first.req)
check('The same claim again is refused, and nothing is sent', again.status === 400, again.body.error ?? '')

// A claim handed over to be sent later: the service has to wake by itself.
const second = await request(false)
const WITHIN = 90
const handed = await post({ ...second.req, within: WITHIN })
check('A claim is taken to be sent within a minute and a half', handed.status === 202 && !!handed.body.held, handed.body.error ?? '')
check('Nothing is paid while it is held', (await tokens(second.to)) === 0n)
let held: sdk.Held | undefined
for (let i = 0; i < 40 && handed.body.held; i++) {
  held = await client.held(handed.body.held)
  if (held.state !== 'waiting') break
  await new Promise((r) => setTimeout(r, 5_000))
}
check('The relayer sent it by itself, with nobody asking', held?.state === 'sent' && !!held.hash, held?.hash ?? held?.error ?? held?.state ?? '')
if (held?.hash) await publicClient.waitForTransactionReceipt({ hash: held.hash })
check('The second new address holds its share', (await tokens(second.to)) === round.tokensPerTicket - second.quote.fee)
check('Two tickets of the round were spent, no more', (await sdk.readRound(publicClient, net.shoal, id)).spent === spentBefore + 2)

// A buy made on request, if the relayer makes buys and a key is given to open a small round that names it as runner.
if (process.env.OPENER_KEY_FILE && info.runsBuys && info.runner) {
  const key = fs.readFileSync(process.env.OPENER_KEY_FILE, 'utf8').trim() as Hex
  const opener = { publicClient, wallet: createWalletClient({ account: privateKeyToAccount(key), chain, transport: http(RPC) }), shoal: net.shoal }
  const run = async (r: unknown) => {
    const res = await fetch(`${URL_}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ round: r }) })
    return { status: res.status, body: (await res.json()) as { hash?: Hex; error?: string } }
  }
  check('It will not make the buy of a round that has bought', (await run(id.toString())).status === 400)
  check('A round written any other way than as a number is refused', (await run(`0x${id.toString(16)}`)).status === 400)
  const SIZE = 5_000_000_000_000n
  const one = await sdk.estimateBuy(publicClient, net.registry, token, SIZE, net.shoal)
  const t = (await publicClient.getBlock()).timestamp
  const made = await sdk.createRound(opener, {
    token,
    ticketSize: SIZE,
    minTokensPerTicket: one ? (one * 80n) / 100n : 1n,
    runner: info.runner,
    minTickets: 2,
    maxTickets: 10,
    commitEnd: t + 45n,
    executeEnd: t + 45n + 3600n,
  })
  const vault = sdk.vaultFromSignature(await opener.wallet.signMessage({ message: sdk.vaultMessage(net.chainId, net.shoal) }), net.chainId, net.shoal)
  await sdk.buyTickets(opener, made.id, sdk.nextCommitments(vault, made.id, await sdk.readTickets(publicClient, net.shoal, made.id), 2), SIZE)
  const early = await run(made.id.toString())
  check('It will not make a buy while the sale is open', early.status === 400, early.body.error ?? '')
  while ((await publicClient.getBlock()).timestamp < t + 46n) await new Promise((r) => setTimeout(r, 3_000))
  // The refusal a moment ago put a short pause on this round.
  let bought = await run(made.id.toString())
  for (let i = 0; i < 6 && bought.status === 429; i++) {
    await new Promise((r) => setTimeout(r, 3_000))
    bought = await run(made.id.toString())
  }
  check(
    `Asked after the close, it makes the buy of round ${made.id}, which named it as runner`,
    bought.status === 200 && !!bought.body.hash,
    bought.body.hash ?? bought.body.error ?? '',
  )
  if (bought.body.hash) await publicClient.waitForTransactionReceipt({ hash: bought.body.hash })
  check('The round has bought', (await sdk.readRound(publicClient, net.shoal, made.id)).bought)
}

console.log(failed ? `${failed} FAILED` : 'all checks passed')
process.exit(failed ? 1 : 0)
