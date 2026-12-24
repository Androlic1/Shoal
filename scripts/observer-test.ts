// The observer against a crowd, on a local copy of BNB Chain with the live
// OpenFour: thirty wallets take tickets, the round buys, and tickets are
// claimed in careful and in careless ways. The observer (sdk/src/observer.ts,
// which uses nothing but public data) must tie every careless claim to its
// wallet, and none of the careful ones.
//   scripts/observer-test.sh starts the local copy and runs this.
//   [OUT=docs/observer-crowd.json] writes what the observer found
import fs from 'node:fs'
import { createPublicClient, createTestClient, createWalletClient, erc20Abi, http, parseEther, zeroAddress, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'
import { deployShoal } from './lib/deploy.js'

const RPC = process.env.RPC ?? 'http://127.0.0.1:8549'
const TOKEN = process.env.TOKEN as Address
const REGISTRY = (process.env.REGISTRY ?? '0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94') as Address
const WALLETS = Number(process.env.WALLETS ?? 30)
const ARTIFACTS = { base: new URL('../web/public/artifacts', import.meta.url).pathname }
if (!TOKEN) throw new Error('Set TOKEN to an OpenFour token that is trading.')
const chain = { ...bsc, rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const test = createTestClient({ chain, transport: http(RPC), mode: 'anvil' })
let failures = 0
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
  if (!ok) failures++
}
const wallet = async () => {
  const account = privateKeyToAccount(generatePrivateKey())
  await test.setBalance({ address: account.address, value: parseEther('1') })
  return createWalletClient({ account, chain, transport: http(RPC) })
}
const fresh = () => privateKeyToAccount(generatePrivateKey()).address
const same = (a: Address | null, b: Address) => a !== null && a.toLowerCase() === b.toLowerCase()

const deployer = await wallet()
const { shoal } = await deployShoal(publicClient, deployer, REGISTRY)
const chainId = await publicClient.getChainId()
const SIZE = parseEther('0.001')
const now = (await publicClient.getBlock()).timestamp
const creator = await wallet()
const { id } = await sdk.createRound(
  { publicClient, wallet: creator, shoal },
  {
    token: TOKEN,
    ticketSize: SIZE,
    minTokensPerTicket: 1n,
    minTickets: 2,
    maxTickets: 200,
    commitEnd: now + 600n,
    executeEnd: now + 600n + 3600n,
    maxPerWallet: 3,
    minWallets: 20,
  },
)

// Thirty wallets, one to three tickets each.
const buyers = await Promise.all(Array.from({ length: WALLETS }, () => wallet()))
const vaults: sdk.Vault[] = []
const took: number[] = []
for (const [i, b] of buyers.entries()) {
  const v = sdk.vaultFromSignature(await b.signMessage({ message: sdk.vaultMessage(chainId, shoal) }), chainId, shoal)
  vaults.push(v)
  const n = 1 + (i % 3)
  took.push(n)
  await sdk.buyTickets({ publicClient, wallet: b, shoal }, id, sdk.nextCommitments(v, id, await sdk.readTickets(publicClient, shoal, id), n), SIZE)
}
await test.increaseTime({ seconds: 601 })
await test.mine({ blocks: 1 })
await sdk.execute({ publicClient, wallet: creator, shoal }, id)
const round = await sdk.readRound(publicClient, shoal, id)
const total = took.reduce((a, b) => a + b, 0)
check(`A round of ${WALLETS} wallets and ${total} tickets buys through OpenFour`, round.state === 'Bought' && round.wallets === WALLETS && round.tickets === total)

const relayerWallet = await wallet()
const me = relayerWallet.account.address
const relayCtx = { publicClient, wallet: relayerWallet, shoal, registry: REGISTRY, chainId, feeBps: 100, gift: 0n, coverGas: false }
const tickets = await sdk.readTickets(publicClient, shoal, id)
const quote = await sdk.quoteSpend({ ...relayCtx, relayer: me }, round, 'claim', false)
const mine = (i: number) => sdk.findTickets(vaults[i]!, id, tickets)
const viaRelayer = async (i: number, n: number, to: Address) => {
  const proof = await sdk.proveSpend(mine(i)[n]!.identity, tickets, { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: me, ...quote }, ARTIFACTS)
  await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, id, 'claim', to, me, quote, proof))
}
// A day passes before anyone claims, so that no claim stands out by its time.
await test.increaseTime({ seconds: 86_400 })
await test.mine({ blocks: 1 })

// Careful: one ticket to a new address, through the relayer. Wallets 0 to 11.
const careful: Address[] = []
for (let i = 0; i < 12; i++) {
  const to = fresh()
  careful.push(to)
  await viaRelayer(i, 0, to)
}

// Careless 1: wallet 12 sends the claim itself, to a new address.
const sentByPayer = fresh()
{
  const proof = await sdk.proveSpend(
    mine(12)[0]!.identity,
    tickets,
    { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to: sentByPayer, relayer: zeroAddress, fee: 0n },
    ARTIFACTS,
  )
  await sdk.claim({ publicClient, wallet: buyers[12]!, shoal }, { id, proof, to: sentByPayer, relayer: zeroAddress, fee: 0n })
}
// Careless 2: wallet 13 claims to itself, through the relayer.
await viaRelayer(13, 0, buyers[13]!.account.address)
// Careless 3: wallet 14 claims to a new address through the relayer, and that address then sends the tokens to wallet 14.
const movedBack = privateKeyToAccount(generatePrivateKey())
await viaRelayer(14, 0, movedBack.address)
{
  await test.setBalance({ address: movedBack.address, value: parseEther('0.01') })
  const w = createWalletClient({ account: movedBack, chain, transport: http(RPC) })
  const amount = await publicClient.readContract({ address: TOKEN, abi: erc20Abi, functionName: 'balanceOf', args: [movedBack.address] })
  const hash = await w.writeContract({ address: TOKEN, abi: erc20Abi, functionName: 'transfer', args: [buyers[14]!.account.address, amount] })
  await publicClient.waitForTransactionReceipt({ hash })
}
// Not careless, but narrowing: wallet 17 (three tickets) claims all three to one new address.
const three = fresh()
for (let n = 0; n < 3; n++) await viaRelayer(17, n, three)

const o = await sdk.observe(publicClient, shoal, id)
const of = (a: Address) => o.receivers.find((r) => r.address.toLowerCase() === a.toLowerCase())!
check('The observer sees every payout', o.paidOut === 18 && o.receivers.length === 16, `${o.paidOut} payouts to ${o.receivers.length} addresses`)
check('A claim sent by the paying wallet is tied to it', same(of(sentByPayer).linkedTo, buyers[12]!.account.address))
check('A claim paid to the paying wallet is tied to it', same(of(buyers[13]!.account.address).linkedTo, buyers[13]!.account.address))
check('Tokens sent on to the paying wallet tie the address to it', same(of(movedBack.address).linkedTo, buyers[14]!.account.address))
check('Nothing else is tied to a wallet', o.linked === 3 && careful.every((a) => of(a).linkedTo === null) && of(three).linkedTo === null)
const worst = Math.max(...careful.map((a) => of(a).guess?.chance ?? 1))
const leftTickets = total - 3
check(
  'For a careful claim the best guess is one of the largest wallets, at its share of the tickets left',
  Math.abs(worst - 3 / leftTickets) < 1e-9,
  `${(worst * 100).toFixed(1)}% against ${(100 / WALLETS).toFixed(1)}% with no information`,
)
const narrowed = of(three)
const fits = took.filter((n, i) => n === 3 && i !== 12 && i !== 13 && i !== 14).length
check(
  'Three tickets to one address narrow it to the wallets that hold three',
  narrowed.guess !== null && Math.abs(narrowed.guess.chance - 1 / fits) < 1e-9 && narrowed.clues.some((c) => c.kind === 'several-tickets' && c.walletsThatFit === fits),
  `${fits} wallets fit, the guess is right ${((narrowed.guess?.chance ?? 0) * 100).toFixed(1)}% of the time`,
)
check(
  'A day after the sale, no claim stands out by its time',
  o.receivers.every((r) => !r.clues.some((c) => c.kind === 'soon-after-the-buy')),
)
check(
  'Claims sent one after another are marked as a burst, whatever the day',
  o.receivers.some((r) => r.clues.some((c) => c.kind === 'in-a-burst')) && o.receivers.every((r) => r.secondsAfterClose !== null),
)

if (process.env.OUT) fs.writeFileSync(process.env.OUT, `${JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`)
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
