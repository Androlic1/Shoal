// The claims of a crowd round, through a relayer that someone hosts.
// Every wallet of the crowd hands the relayer one claim to a new address,
// with a gift of coin for fees, to be sent at a moment of the relayer's
// choosing within SPREAD seconds of claims opening; the round's other
// tickets stay unclaimed. In a round that pays shares in parts, the wallet
// hands over one claim for every part of that ticket, each to a new address
// of its own; a part that opens further ahead than a relayer holds a claim
// is left for a later run. When all are sent, every third new address moves
// half of its tokens on to another new address, paying the fee out of the
// gift, so that an observer has receivers that acted and receivers that did
// not. Run again with the same file to pick up where it stopped.
//
//   RPC=...  RELAYER_URL=https://...  ROUND=<round id>  CROWD_FILE=/path/outside/the/repo
//   [NETWORK=bscTestnet] [SPREAD=3600] [FEE_COIN_KEY_FILE=/path/outside/the/repo]
//   [ALL=1]  every ticket of every wallet is claimed, not one ticket a wallet
// CROWD_FILE is the file scripts/sealed-launch.ts or crowd-round.ts keeps the
// round's wallets in. The keys of the new addresses are test-network keys and
// are added to it. Where the gift is too small for a transfer, the wallet in
// FEE_COIN_KEY_FILE sends the difference; without it the run stops there.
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
const SPREAD = Number(process.env.SPREAD ?? 3600)
const ALL = process.env.ALL === '1'
const FILE = need('CROWD_FILE')
const net = JSON.parse(fs.readFileSync(new URL(`../web/src/deployments/${process.env.NETWORK ?? 'bscTestnet'}.json`, import.meta.url), 'utf8')) as {
  chainId: number
  test: boolean
  shoal: Address
}
if (!net.test) throw new Error('This is for test networks only.')
type Handed = { wallet: number; part?: number; ticket?: number; to: Address; key: Hex; held: string; moved?: Hex }
const crowd = JSON.parse(fs.readFileSync(FILE, 'utf8')) as { round: string; keys: Hex[]; handed?: Handed[] }
if (crowd.round !== id.toString()) throw new Error(`CROWD_FILE holds the keys of round ${crowd.round}.`)
const save = () => fs.writeFileSync(FILE, `${JSON.stringify(crowd, null, 2)}\n`, { mode: 0o600 })
const chain = { ...bsc, id: net.chainId, rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const walletOf = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(RPC) })
const ARTIFACTS = { base: new URL('../web/public/artifacts', import.meta.url).pathname }
let failed = 0
const check = (what: string, ok: boolean, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`)
}

const round = await sdk.readRound(publicClient, net.shoal, id)
if (round.state !== 'Bought') throw new Error(`Round ${id} has not bought.`)
const tickets = await sdk.readTickets(publicClient, net.shoal, id)
const client = new sdk.RelayerClient(URL_)
const info = await client.info()
check('The relayer is neither the opener nor a paying wallet', info.relayer.toLowerCase() !== round.creator.toLowerCase())

crowd.handed ??= []
// The relayer takes only so many requests a minute; wait and ask again.
const patient = async <T>(ask: () => Promise<T>): Promise<T> => {
  for (;;) {
    try {
      return await ask()
    } catch (e) {
      if (!/Too many/.test(String((e as Error).message))) throw e
      await new Promise((r) => setTimeout(r, 65_000))
    }
  }
}
const done = new Set(crowd.handed.map((h) => `${h.wallet}:${h.part ?? 0}:${h.ticket ?? 0}`))
const now = (await publicClient.getBlock()).timestamp
// The parts a relayer will hold a claim for now: those that open within its limit.
const parts = Array.from({ length: round.parts }, (_, part) => part).filter((part) => sdk.partOpensAt(round, part) <= now + BigInt(sdk.MAX_HOLD_AHEAD))
if (parts.length < round.parts) console.log(`parts ${parts.length + 1} to ${round.parts} open too far ahead to hand over now; run again nearer their time`)
let expected = 0
for (const [i, k] of crowd.keys.entries()) {
  // Without ALL a wallet claims its first ticket, whose claims are known without asking for its key again.
  if (!ALL && parts.every((part) => done.has(`${i}:${part}:0`))) {
    expected += parts.length
    continue
  }
  const w = walletOf(k)
  const vault = sdk.vaultFromSignature(await w.signMessage({ message: sdk.vaultMessage(net.chainId, net.shoal) }), net.chainId, net.shoal)
  const mine = sdk.findTickets(vault, id, tickets).slice(0, ALL ? undefined : 1)
  expected += mine.length * parts.length
  for (const [t, ticket] of mine.entries()) {
    for (const part of parts) {
      if (done.has(`${i}:${part}:${t}`)) continue
      const quote = await patient(() => client.quote(id, 'claim', true, part))
      const key = generatePrivateKey()
      const to = privateKeyToAccount(key).address
      const proof = await sdk.proveSpend(
        ticket.identity,
        tickets,
        { chainId: net.chainId, shoal: net.shoal, round: id, action: sdk.ACTION_CLAIM, part, to, relayer: info.relayer, ...quote },
        ARTIFACTS,
      )
      const req = sdk.relayRequest(net.chainId, net.shoal, id, 'claim', to, info.relayer, quote, proof, part)
      const held = await patient(() => client.sendLater(req, SPREAD))
      crowd.handed.push({ wallet: i, ...(round.parts > 1 ? { part } : {}), ...(t > 0 ? { ticket: t } : {}), to, key, held: held.id })
      save()
      console.log(
        `wallet ${i + 1}${t > 0 ? `, ticket ${t + 1}` : ''}${round.parts > 1 ? `, part ${part + 1}` : ''}: one claim handed over, to be sent by ${new Date(held.by * 1000).toISOString()}`,
      )
    }
  }
}
check(
  `${crowd.handed.length} claims handed to the relayer, each to a new address of its own with a gift of coin`,
  crowd.handed.length === expected && new Set(crowd.handed.map((h) => h.to)).size === crowd.handed.length,
)

let states: sdk.Held[] = []
for (;;) {
  states = []
  for (const h of crowd.handed) {
    // A relayer forgets a request some time after sending it. One it no longer knows counts as sent only if the claim's address was paid.
    const state = await patient(() => client.held(h.held)).catch(async (e: Error) => {
      if (!/No such held request/.test(e.message)) throw e
      const paid = h.moved !== undefined || (await publicClient.readContract({ address: round.token, abi: erc20Abi, functionName: 'balanceOf', args: [h.to] })) > 0n
      return { id: h.held, by: 0, state: paid ? 'sent' : 'dropped', ...(paid ? {} : { error: 'forgotten by the relayer and not paid' }) } as sdk.Held
    })
    states.push(state)
  }
  const waiting = states.filter((x) => x.state === 'waiting').length
  console.log(`${new Date().toISOString()} sent ${states.filter((x) => x.state === 'sent').length}, waiting ${waiting}`)
  if (waiting === 0) break
  await new Promise((r) => setTimeout(r, 120_000))
}
for (const x of states) if (x.hash) await publicClient.waitForTransactionReceipt({ hash: x.hash })
check(
  'The relayer sent every claim it held',
  states.every((x) => x.state === 'sent'),
  states
    .filter((x) => x.state === 'dropped')
    .map((x) => x.error)
    .join('; '),
)

// Every third new address acts: half of its tokens go on to another new
// address, and the fee comes out of the coin the claim carried.
const gasPrice = await publicClient.getGasPrice()
let acted = 0
let helped = 0
const feeCoinFile = process.env.FEE_COIN_KEY_FILE
const feeCoin = feeCoinFile ? walletOf(fs.readFileSync(feeCoinFile, 'utf8').trim() as Hex) : null
for (const [n, h] of crowd.handed.entries()) {
  if (n % 3 !== 0) continue
  if (!h.moved) {
    const has = await publicClient.readContract({ address: round.token, abi: erc20Abi, functionName: 'balanceOf', args: [h.to] })
    if (has === 0n) continue
    const on = privateKeyToAccount(generatePrivateKey()).address
    // With very small tickets the gift can be less than one transfer costs.
    // FEE_COIN_KEY_FILE names a wallet that then sends the difference; that
    // transfer is public, and the run says how many addresses needed it.
    const gas = await publicClient.estimateContractGas({ address: round.token, abi: erc20Abi, functionName: 'transfer', args: [on, has / 2n], account: h.to })
    const short = ((gas * 12n) / 10n) * gasPrice - (await publicClient.getBalance({ address: h.to }))
    if (short > 0n) {
      if (!feeCoin) throw new Error(`The gift does not pay for a transfer from ${h.to}: ${short} wei short. Set FEE_COIN_KEY_FILE to a wallet that sends the difference.`)
      await publicClient.waitForTransactionReceipt({ hash: await feeCoin.sendTransaction({ to: h.to, value: short, gasPrice }) })
      helped++
    }
    const hash = await walletOf(h.key).writeContract({ address: round.token, abi: erc20Abi, functionName: 'transfer', args: [on, has / 2n], gas: (gas * 12n) / 10n, gasPrice })
    await publicClient.waitForTransactionReceipt({ hash })
    h.moved = hash
    save()
  }
  acted++
}
check(
  'A third of the new addresses moved tokens on, paying the fee from the gift they were given',
  acted === Math.ceil(crowd.handed.length / 3),
  helped ? `${acted}; the gift was too small for ${helped} of them in this run, and another wallet sent the difference` : `${acted}`,
)
console.log(failed ? `${failed} FAILED` : 'all checks passed')
process.exit(failed ? 1 : 0)
