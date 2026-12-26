// The observer against a crowd, on a local copy of BNB Chain with the live
// OpenFour: thirty wallets take tickets, the round buys, and tickets are
// claimed in careful and in careless ways. The observer (sdk/src/observer.ts,
// which uses nothing but public data) must tie every careless claim to its
// wallet, and none of the careful ones. The wallets get their first coin in
// different ways (four owner groups, a busy address, coin with no sender to
// see), some receiving addresses act afterwards and some do nothing, and the
// claims differ in relayer and in gift: the observer must report each exactly.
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
/// A wallet whose first coin is a plain transfer from `from`, as a wallet filled from a main wallet is.
const fundedBy = async (from: Awaited<ReturnType<typeof wallet>>) => {
  const account = privateKeyToAccount(generatePrivateKey())
  await publicClient.waitForTransactionReceipt({ hash: await from.sendTransaction({ to: account.address, value: parseEther('0.05') }) })
  return createWalletClient({ account, chain, transport: http(RPC) })
}
const same = (a: Address | null, b: Address) => a !== null && a.toLowerCase() === b.toLowerCase()

// Idle blocks first. The observer searches back through old state for the block in which a wallet first held coin,
// in strides that can overshoot by three times the distance searched. With these blocks in between, the search
// ends on this local chain and never asks the public node behind it for state older than the copy, which that node
// refuses on some days.
for (let i = 0; i < 260; i++) await test.mine({ blocks: 1 })
const deployer = await wallet()
const since = await publicClient.getBlockNumber()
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

// Thirty wallets, one to three tickets each, and where their first coin comes from:
//   0 to 5    one funding address                      owner group A
//   6 to 9    another funding address                  owner group B
//   22        coin with no sender to see; it then funds 23 and 24      owner group C
//   25, 26    the wallet that opened the round         owner group D
//   27        the relayer that will send the claims    alone, and named
//   16        a funding address of its own             alone
//   28, 29    a busy address, as an exchange is        not grouped
//   the rest  coin with no sender to see               alone
const relayerWallet = await wallet()
const funderA = await wallet()
const funderB = await wallet()
const funder = await wallet()
const busy = await wallet()
await test.setNonce({ address: busy.account.address, nonce: 5000 })
const buyers: Awaited<ReturnType<typeof wallet>>[] = []
for (let i = 0; i < WALLETS; i++) {
  const from =
    i <= 5 ? funderA : i <= 9 ? funderB : i === 16 ? funder : i === 23 || i === 24 ? buyers[22]! : i === 25 || i === 26 ? creator : i === 27 ? relayerWallet : i >= 28 ? busy : null
  buyers.push(from ? await fundedBy(from) : await wallet())
}
const address = (i: number) => buyers[i]!.account.address
const vaults: sdk.Vault[] = []
const took: number[] = []
for (const [i, b] of buyers.entries()) {
  const v = sdk.vaultFromSignature(await b.signMessage({ message: sdk.vaultMessage(chainId, shoal) }), chainId, shoal)
  vaults.push(v)
  const n = 1 + (i % 3)
  took.push(n)
  await sdk.buyTickets({ publicClient, wallet: b, shoal }, id, sdk.nextCommitments(v, id, await sdk.readTickets(publicClient, shoal, id), n), SIZE)
}
// A second, small round at the same time: wallet 21 and two wallets that are not in the first.
const others = [buyers[21]!, await wallet(), await wallet()]
const { id: id2 } = await sdk.createRound(
  { publicClient, wallet: creator, shoal },
  { token: TOKEN, ticketSize: SIZE, minTokensPerTicket: 1n, minTickets: 2, maxTickets: 20, commitEnd: now + 600n, executeEnd: now + 600n + 3600n },
)
const vault21 = vaults[21]!
for (const b of others) {
  const v = b === buyers[21] ? vault21 : sdk.vaultFromSignature(await b.signMessage({ message: sdk.vaultMessage(chainId, shoal) }), chainId, shoal)
  await sdk.buyTickets({ publicClient, wallet: b, shoal }, id2, sdk.nextCommitments(v, id2, await sdk.readTickets(publicClient, shoal, id2), 1), SIZE)
}
await test.increaseTime({ seconds: 601 })
await test.mine({ blocks: 1 })
await sdk.execute({ publicClient, wallet: creator, shoal }, id)
await sdk.execute({ publicClient, wallet: creator, shoal }, id2)
const round = await sdk.readRound(publicClient, shoal, id)
const total = took.reduce((a, b) => a + b, 0)
check(`A round of ${WALLETS} wallets and ${total} tickets buys through OpenFour`, round.state === 'Bought' && round.wallets === WALLETS && round.tickets === total)

const me = relayerWallet.account.address
const GIFT = 20_000_000_000_000n
const relayCtx = { publicClient, wallet: relayerWallet, shoal, registry: REGISTRY, chainId, feeBps: 100, gift: GIFT, coverGas: false }
// A second relayer, which one claim goes through.
const secondRelayer = await wallet()
const second = { ...relayCtx, wallet: secondRelayer }
const tickets = await sdk.readTickets(publicClient, shoal, id)
const mine = (i: number) => sdk.findTickets(vaults[i]!, id, tickets)
/// A claim through a relayer; with a gift of coin unless told otherwise.
/// `above` is added to the fee the relayer quotes: the fee of a relayer that prices by the moment, asked at another moment.
const viaRelayer = async (i: number, n: number, to: Address, how: { ctx?: typeof relayCtx; gift?: boolean; above?: bigint } = {}) => {
  const ctx = how.ctx ?? relayCtx
  const relayer = ctx.wallet.account.address
  const asked = await sdk.quoteSpend({ ...ctx, relayer }, round, 'claim', how.gift ?? true)
  const quote = { ...asked, fee: asked.fee + (how.above ?? 0n) }
  if (quote.gift > 0n !== (how.gift ?? true)) throw new Error('The relayer did not quote the gift the test asked for.')
  const proof = await sdk.proveSpend(mine(i)[n]!.identity, tickets, { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer, ...quote }, ARTIFACTS)
  await sdk.relay(ctx, sdk.relayRequest(chainId, shoal, id, 'claim', to, relayer, quote, proof))
}
// A day passes before anyone claims, so that no claim stands out by its time.
await test.increaseTime({ seconds: 86_400 })
await test.mine({ blocks: 1 })

// Careful: one ticket to a new address, through the relayer. Wallets 0 to 11.
// Wallet 10 uses the second relayer, and wallet 11 asks for no gift of coin: careful, and still set apart from the crowd.
// Wallets 8 and 9 pay a fee that no other claim pays, the same for both: what a relayer that priced its fee by
// the moment would have left on two claims asked for together. The relayer here quotes one fee to everyone, so
// the test puts the difference in by hand.
const ODD_FEE = 12_345n
const carefulKeys = Array.from({ length: 12 }, () => privateKeyToAccount(generatePrivateKey()))
const careful: Address[] = carefulKeys.map((k) => k.address)
for (let i = 0; i < 12; i++) await viaRelayer(i, 0, careful[i]!, i === 10 ? { ctx: second } : i === 11 ? { gift: false } : i === 8 || i === 9 ? { above: ODD_FEE } : {})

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

// Careless 4: wallet 15 sends a little coin for fees to a new address, then claims to it.
const paidFor = fresh()
await publicClient.waitForTransactionReceipt({ hash: await buyers[15]!.sendTransaction({ to: paidFor, value: parseEther('0.001') }) })
await viaRelayer(15, 0, paidFor)
// Careless 5: the address that filled wallet 16 also sends coin to the new address wallet 16 claims to.
const sameSource = fresh()
await publicClient.waitForTransactionReceipt({ hash: await funder.sendTransaction({ to: sameSource, value: parseEther('0.001') }) })
await viaRelayer(16, 0, sameSource)
// No tie: wallet 28 claims to an address whose first coin came from the busy address that also filled wallets 28 and 29.
const busyFed = fresh()
await publicClient.waitForTransactionReceipt({ hash: await busy.sendTransaction({ to: busyFed, value: parseEther('0.001') }) })
await viaRelayer(28, 0, busyFed)
// Careless 6: wallet 20 claims to a new address, which sends the token to a second new address, which sends it to wallet 20.
const send = async (from: ReturnType<typeof privateKeyToAccount>, to: Address) => {
  await test.setBalance({ address: from.address, value: parseEther('0.01') })
  const w = createWalletClient({ account: from, chain, transport: http(RPC) })
  const amount = await publicClient.readContract({ address: TOKEN, abi: erc20Abi, functionName: 'balanceOf', args: [from.address] })
  await publicClient.waitForTransactionReceipt({ hash: await w.writeContract({ address: TOKEN, abi: erc20Abi, functionName: 'transfer', args: [to, amount] }) })
}
const hop = privateKeyToAccount(generatePrivateKey())
const between = privateKeyToAccount(generatePrivateKey())
await viaRelayer(20, 0, hop.address)
await send(hop, between.address)
await send(between, buyers[20]!.account.address)
// A lead, not a tie: wallets 18 and 19 claim to two new addresses, and both send the token on to one and the same address.
const gathered = [privateKeyToAccount(generatePrivateKey()), privateKeyToAccount(generatePrivateKey())]
const pot = fresh()
await viaRelayer(18, 0, gathered[0]!.address)
await viaRelayer(19, 0, gathered[1]!.address)
for (const g of gathered) await send(g, pot)
// Careless 7: wallet 21 uses one address for its payout in this round and in the small round.
const reused = fresh()
await viaRelayer(21, 0, reused)
{
  const round2 = await sdk.readRound(publicClient, shoal, id2)
  const tickets2 = await sdk.readTickets(publicClient, shoal, id2)
  const quote2 = await sdk.quoteSpend({ ...relayCtx, relayer: me }, round2, 'claim', false)
  const proof = await sdk.proveSpend(
    sdk.findTickets(vault21, id2, tickets2)[0]!.identity,
    tickets2,
    { chainId, shoal, round: id2, action: sdk.ACTION_CLAIM, to: reused, relayer: me, ...quote2 },
    ARTIFACTS,
  )
  await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, id2, 'claim', reused, me, quote2, proof))
}

// The first four careful addresses do something afterwards: each sends its tokens on to a new address of its own.
// The other eight, and the address that took three tickets, do nothing at all.
for (const k of carefulKeys.slice(0, 4)) await send(k, fresh())

// The observer reads through a client of its own, so that its requests can be counted.
let requests = 0
const byMethod = new Map<string, number>()
const watching = createPublicClient({
  chain,
  transport: http(RPC, {
    onFetchRequest: async (_, init) => {
      requests++
      const method = (JSON.parse(String(init.body)) as { method: string }).method
      byMethod.set(method, (byMethod.get(method) ?? 0) + 1)
    },
  }),
})
const steps: string[] = []
const started = Date.now()
// One address at a time: this local node (anvil 1.5) can stop answering altogether when several questions about
// old state reach it at once, which a real node does not do. `since` is the block the contract was deployed in.
const o = await sdk.observe(watching, shoal, id, { since, concurrency: 1, onProgress: (p) => steps.push(p.step) })
const took_s = (Date.now() - started) / 1000
const of = (a: Address) => o.receivers.find((r) => r.address.toLowerCase() === a.toLowerCase())!
check('The observer sees every payout', o.paidOut === 25 && o.receivers.length === 23 && o.version === 3, `${o.paidOut} payouts to ${o.receivers.length} addresses`)
check('A claim sent by the paying wallet is tied to it', same(of(sentByPayer).linkedTo, buyers[12]!.account.address))
check('A claim paid to the paying wallet is tied to it', same(of(buyers[13]!.account.address).linkedTo, buyers[13]!.account.address))
check('Tokens sent on to the paying wallet tie the address to it', same(of(movedBack.address).linkedTo, buyers[14]!.account.address))
check('Coin sent to the new address by the paying wallet ties the address to it', same(of(paidFor).linkedTo, buyers[15]!.account.address))
check(
  'Coin from the address that also filled one paying wallet ties the new address to that wallet',
  same(of(sameSource).linkedTo, buyers[16]!.account.address) && of(sameSource).clues.some((c) => c.kind === 'shares-a-funder' && c.wallets.length === 1),
)
check('Tokens sent to the paying wallet through one address in between tie the address to it', same(of(hop.address).linkedTo, buyers[20]!.account.address))
check(
  'One address paid in two rounds is tied to the only wallet that paid in both',
  same(of(reused).linkedTo, buyers[21]!.account.address) && of(reused).clues.some((c) => c.kind === 'paid-in-other-rounds' && c.walletsInAll === 1),
)
check(
  'Two addresses that send the token to one place are marked, and tied to no wallet',
  gathered.every((g) => of(g.address).linkedTo === null && of(g.address).clues.some((c) => c.kind === 'same-destination' && c.others === 1)),
)
check(
  'Nothing else is tied to a wallet',
  o.linked === 7 &&
    careful.every((a) => of(a).linkedTo === null && !of(a).clues.some((c) => c.kind === 'used-before' || c.kind === 'paid-in-other-rounds')) &&
    of(three).linkedTo === null,
)
check('The observer says what it did not look at', o.notChecked.length > 0 && !o.notChecked.some((n) => /does not serve|did not serve/.test(n)), o.notChecked.join(' | '))
const worst = Math.max(...careful.map((a) => of(a).guess?.chance ?? 1))
const leftTickets = total - 7
check(
  'For a careful claim the best guess is one of the largest wallets, at its share of the tickets left',
  Math.abs(worst - 3 / leftTickets) < 1e-9,
  `${(worst * 100).toFixed(1)}% against ${(100 / WALLETS).toFixed(1)}% with no information`,
)
const narrowed = of(three)
const fits = took.filter((n, i) => n === 3 && ![12, 13, 14, 15, 16, 20, 21].includes(i)).length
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

// ---- addresses are not people: owner groups by first funding
const groupOf = (i: number) => o.payers.find((p) => same(p.wallet, address(i)))!.group
const fundingOf = (i: number) => o.payers.find((p) => same(p.wallet, address(i)))!.funding
const together = (list: number[]) => list.every((i) => groupOf(i) === groupOf(list[0]!)) && o.groups[groupOf(list[0]!)]!.wallets.length === list.length
const ticketsOf = (list: number[]) => list.reduce((n, i) => n + took[i]!, 0)
const [A, B, C, D] = [
  [0, 1, 2, 3, 4, 5],
  [6, 7, 8, 9],
  [22, 23, 24],
  [25, 26],
]
const gA = o.groups[groupOf(0)]!
check(
  'Six wallets filled by one address are one owner group, with that address and their tickets',
  together(A!) && same(gA.funder, funderA.account.address) && gA.tickets === ticketsOf(A!) && gA.tickets === 12 && gA.role === null && groupOf(0) === 0,
  `${gA.wallets.length} wallets, ${gA.tickets} tickets`,
)
check(
  'Four wallets filled by another address are a second group',
  together(B!) && same(o.groups[groupOf(6)]!.funder, funderB.account.address) && o.groups[groupOf(6)]!.tickets === 7,
)
check(
  'A paying wallet that funded two others is one group with them',
  together(C!) &&
    o.groups[groupOf(22)]!.role === 'payer' &&
    same(o.groups[groupOf(22)]!.funder, address(22)) &&
    o.groups[groupOf(22)]!.tickets === 6 &&
    fundingOf(22).state === 'hidden',
)
const fD = fundingOf(25)
check(
  "Two wallets funded by the round's opener are one group, and the relation is named",
  together(D!) &&
    o.groups[groupOf(25)]!.role === 'opener' &&
    fD.state === 'found' &&
    fD.role === 'opener' &&
    same(fD.funder, creator.account.address) &&
    o.groups[groupOf(25)]!.tickets === 5,
)
const f27 = fundingOf(27)
check(
  'A wallet funded by the relayer that sent the claims is named so',
  f27.state === 'found' &&
    f27.role === 'relayer' &&
    same(f27.funder, me) &&
    f27.busy === null &&
    o.groups[groupOf(27)]!.wallets.length === 1 &&
    o.groups[groupOf(27)]!.role === 'relayer',
)
const f28 = fundingOf(28)
const f29 = fundingOf(29)
check(
  'Two wallets funded by a busy address are not grouped, and the reason is given',
  f28.state === 'found' &&
    f29.state === 'found' &&
    same(f28.funder, busy.account.address) &&
    f28.busy !== null &&
    f28.busy.sent > sdk.BUSY_FUNDER_SENT &&
    !f28.busy.contract &&
    f29.busy !== null &&
    groupOf(28) !== groupOf(29) &&
    o.groups[groupOf(28)]!.wallets.length === 1 &&
    o.groups[groupOf(29)]!.wallets.length === 1 &&
    o.groups[groupOf(28)]!.funder === null,
  f28.state === 'found' && f28.busy ? `${f28.busy.sent} transactions sent by the funder` : '',
)
const f16 = fundingOf(16)
const alone = [10, 11, 12, 13, 14, 15, 17, 18, 19, 20, 21]
check(
  'A wallet with a funder of its own is alone, and so is every wallet whose first coin has no sender to see',
  f16.state === 'found' &&
    same(f16.funder, funder.account.address) &&
    f16.busy === null &&
    o.groups[groupOf(16)]!.wallets.length === 1 &&
    alone.every((i) => fundingOf(i).state === 'hidden' && o.groups[groupOf(i)]!.wallets.length === 1),
)
check(
  'Nineteen owner groups in all, every wallet in exactly one, the largest first',
  o.groups.length === 19 &&
    o.groups.reduce((n, g) => n + g.wallets.length, 0) === WALLETS &&
    o.groups.reduce((n, g) => n + g.tickets, 0) === total &&
    o.groups.every((g, i) => i === 0 || g.tickets <= o.groups[i - 1]!.tickets) &&
    o.groups.filter((g) => g.wallets.length > 1).length === 4,
  `${o.groups.length} groups`,
)
check(
  'The summary says so in one line',
  o.summary.groups ===
    '30 paying wallets in 19 owner groups by first funding; the largest holds 12 of 60 tickets. The first funding of 12 could not be read; nothing is assumed about them. 2 were funded by a busy address, not grouped.',
  o.summary.groups,
)
check(
  'It names the wallets funded by somebody in the round',
  JSON.stringify(o.summary.relations) ===
    JSON.stringify([
      "2 paying wallets got their first coin from the round's opener.",
      '1 paying wallet got its first coin from a relayer that sent claims of the round.',
      '2 paying wallets got their first coin from another paying wallet.',
    ]),
  o.summary.relations.join(' '),
)
check(
  'A receiving address funded by the busy address is tied to nothing by it',
  of(busyFed).linkedTo === null && of(busyFed).clues.some((c) => c.kind === 'shares-a-funder' && c.busy === true && c.wallets.length === 2) && of(busyFed).guess !== null,
)
// The guess, counted by owner. For one ticket: the tickets the largest group still has in play, over all in play.
const byGroup = careful.map((a) => of(a).guessByGroup)
check(
  'For a careful claim the guess by owner group is the largest group, at its share of the tickets left',
  byGroup.every((g) => g !== null && g.group === groupOf(0) && Math.abs(g.chance - 12 / leftTickets) < 1e-9) &&
    o.bestGuessByGroup !== null &&
    o.bestGuessByGroup >= 12 / leftTickets,
  `${((12 / leftTickets) * 100).toFixed(1)}% by group against ${((3 / leftTickets) * 100).toFixed(1)}% by wallet`,
)
// Three tickets: C(12,3) ways from group A, against C(7,3) + C(6,3) + C(5,3) from the other groups and one each from the three single wallets that hold three.
check(
  'For three tickets to one address the guess by group counts the ways each owner could hold them',
  narrowed.guessByGroup !== null && narrowed.guessByGroup.group === groupOf(0) && Math.abs(narrowed.guessByGroup.chance - 220 / (220 + 35 + 20 + 10 + 3)) < 1e-9,
  `${((narrowed.guessByGroup?.chance ?? 0) * 100).toFixed(1)}%`,
)
check('The best guess by group is the three-ticket one', o.bestGuessByGroup !== null && Math.abs(o.bestGuessByGroup - 220 / 288) < 1e-9)

// ---- receivers that never acted
const acted = [...careful.slice(0, 4), ...gathered.map((g) => g.address)]
const inert = [...careful.slice(4), three, busyFed]
check(
  'Six untied addresses have acted since, ten have done nothing, seven are tied',
  o.summary.tied === 7 &&
    o.summary.acted === 6 &&
    o.summary.inert === 10 &&
    acted.every((a) => of(a).status === 'acted' && of(a).acted && of(a).movedToken && of(a).sent > 0) &&
    inert.every((a) => of(a).status === 'inert' && !of(a).acted && of(a).sent === 0 && !of(a).movedToken) &&
    o.receivers.filter((r) => r.status === 'tied').every((r) => r.linkedTo !== null),
  `${o.summary.tied} tied, ${o.summary.acted} acted, ${o.summary.inert} inert`,
)
check(
  'The summary keeps the three apart',
  o.summary.receivers === '23 receiving addresses: 7 tied to a paying wallet; 6 have acted since and are not tied; 10 have done nothing yet: nothing to test.' &&
    o.summary.headline === '6 receiving addresses have acted since being paid and nothing ties them to a wallet; 10 more have done nothing yet.',
  `${o.summary.receivers} ${o.summary.headline}`,
)

// ---- choices that split the crowd
const rareOf = (a: Address) => of(a).clues.find((c) => c.kind === 'rare-choice')
check(
  'The claims are counted by relayer and by gift',
  o.splits.claims === 25 &&
    JSON.stringify(o.splits.byRelayer.map((x) => [x.relayer?.toLowerCase() ?? null, x.claims])) ===
      JSON.stringify([
        [me.toLowerCase(), 23],
        [secondRelayer.account.address.toLowerCase(), 1],
        [null, 1],
      ]) &&
    JSON.stringify(o.splits.byGift) ===
      JSON.stringify([
        { gift: true, claims: 23 },
        { gift: false, claims: 2 },
      ]),
  JSON.stringify(o.splits.byRelayer.map((x) => x.claims)),
)
const r10 = rareOf(careful[10]!)
const r11 = rareOf(careful[11]!)
const rDirect = rareOf(sentByPayer)
check(
  'The one claim through the second relayer is a lead',
  r10?.kind === 'rare-choice' &&
    same(r10.relayer, secondRelayer.account.address) &&
    r10.relayerClaims === 1 &&
    r10.gift &&
    r10.of === 25 &&
    sdk.clueText(r10) === `the only claim of 25 sent through relayer ${r10.relayer}`,
  r10 ? sdk.clueText(r10) : 'no lead',
)
check(
  'The claim without a gift is a lead',
  r11?.kind === 'rare-choice' &&
    same(r11.relayer, me) &&
    !r11.gift &&
    r11.giftClaims === 2 &&
    r11.claims === 1 &&
    sdk.clueText(r11) === 'one of only 2 claims of 25 without a gift of coin',
  r11 ? sdk.clueText(r11) : 'no lead',
)
check(
  'The claim sent directly is a lead on both counts',
  rDirect?.kind === 'rare-choice' &&
    rDirect.relayer === null &&
    sdk.clueText(rDirect) === 'the only claim of 25 sent directly, without a relayer, and one of only 2 claims without a gift of coin',
  rDirect ? sdk.clueText(rDirect) : 'no lead',
)
check('No other claim is set apart by how it was sent', o.receivers.filter((r) => r.clues.some((c) => c.kind === 'rare-choice')).length === 3)

// ---- equal fees and gifts that few claims carry
const sameOf = (a: Address) => of(a).clues.find((c) => c.kind === 'same-amounts')
const usual = await sdk.quoteSpend({ ...relayCtx, relayer: me }, round, 'claim', true)
const bare = await sdk.quoteSpend({ ...relayCtx, relayer: me }, round, 'claim', false)
check(
  'The fees and gifts the claims carry are counted: one pair for nearly all, and the pairs that differ',
  JSON.stringify(o.splits.byAmounts.map((x) => [x.relayer.toLowerCase(), x.fee, x.gift, x.claims])) ===
    JSON.stringify([
      [me.toLowerCase(), usual.fee.toString(), GIFT.toString(), 20],
      [me.toLowerCase(), (usual.fee + ODD_FEE).toString(), GIFT.toString(), 2],
      [secondRelayer.account.address.toLowerCase(), usual.fee.toString(), GIFT.toString(), 1],
      [me.toLowerCase(), bare.fee.toString(), '0', 1],
    ]),
  JSON.stringify(o.splits.byAmounts.map((x) => x.claims)),
)
const s8 = sameOf(careful[8]!)
const s9 = sameOf(careful[9]!)
check(
  'Two claims with the same fee that no other claim carries are joined as one sitting',
  s8?.kind === 'same-amounts' &&
    s8.fee === (usual.fee + ODD_FEE).toString() &&
    s8.gift === GIFT.toString() &&
    s8.others === 1 &&
    s8.claims === 2 &&
    s8.of === 25 &&
    JSON.stringify(s9) === JSON.stringify(s8),
  s8 ? sdk.clueText(s8) : 'no lead',
)
check(
  'No claim that carries the fee quoted to everyone gets that lead, and the lead ties no address to a wallet',
  o.receivers.filter((r) => r.clues.some((c) => c.kind === 'same-amounts')).length === 2 && of(careful[8]!).linkedTo === null && of(careful[9]!).linkedTo === null,
)
check(
  'The work is reported as it goes, and stays within its budget of requests',
  steps.length >= 7 && steps.some((x) => x.startsWith('Finding who funded each paying wallet (30 of 30)')) && requests < 800,
  `${requests} requests in ${took_s.toFixed(1)} s: ${[...byMethod.entries()]
    .sort((x, y) => y[1] - x[1])
    .map(([m, n]) => `${m.replace('eth_', '')} ${n}`)
    .join(', ')}`,
)

if (process.env.OUT) fs.writeFileSync(process.env.OUT, `${JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`)
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
