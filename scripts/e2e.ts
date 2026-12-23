// The whole story against a local copy of BNB Chain with the live OpenFour:
// open a round, three wallets buy tickets, one buy through OpenFour, private
// claims through a relayer, a backer pass, and the public audit.
//   anvil --fork-url <bsc rpc>   (in another terminal, or let scripts/e2e.sh start it)
//   RPC=http://127.0.0.1:8545 TOKEN=0x... npx tsx scripts/e2e.ts
import { createPublicClient, createTestClient, createWalletClient, erc20Abi, formatEther, formatUnits, http, parseEther, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'
import { artifact, deployShoal } from './lib/deploy.js'

const RPC = process.env.RPC ?? 'http://127.0.0.1:8545'
const TOKEN = process.env.TOKEN as Address
const REGISTRY = (process.env.REGISTRY ?? '0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94') as Address
const ARTIFACTS = { base: new URL('../web/public/artifacts', import.meta.url).pathname }
if (!TOKEN) throw new Error('Set TOKEN to an OpenFour token that is trading.')

// The chain is whatever the node says it is: BNB Chain, its testnet, or a local copy of either.
const chain = { ...bsc, id: await createPublicClient({ transport: http(RPC) }).getChainId(), rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const test = createTestClient({ chain, transport: http(RPC), mode: 'anvil' })
let failures = 0
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
  if (!ok) failures++
}
const wallet = async (eth = '1') => {
  const account = privateKeyToAccount(generatePrivateKey())
  if (eth !== '0') await test.setBalance({ address: account.address, value: parseEther(eth) })
  return createWalletClient({ account, chain, transport: http(RPC) })
}
const deployer = await wallet()
const { shoal } = await deployShoal(publicClient, deployer, REGISTRY)
const chainId = await publicClient.getChainId()
console.log(`chain ${chainId}, Shoal at ${shoal}`)

const of = await sdk.readOpenFourToken(publicClient, REGISTRY, TOKEN)
check('OpenFour knows the token and it is trading', of.exists && of.tradable, `${of.symbol}, ${of.phase}`)
const token = await sdk.readToken(publicClient, TOKEN)

const SIZE = parseEther('0.002')
const estimate = await sdk.estimateBuy(publicClient, REGISTRY, TOKEN, SIZE * 6n, deployer.account.address)
check("OpenFour quotes the round's buy", estimate !== null, estimate ? `${formatUnits(estimate, token.decimals)} ${token.symbol} for 6 tickets` : '')
const minPerTicket = (((estimate ?? 6n) / 6n) * 90n) / 100n // 10% under the quote

const now = (await publicClient.getBlock()).timestamp
const creator = await wallet()
const { id } = await sdk.createRound(
  { publicClient, wallet: creator, shoal },
  {
    token: TOKEN,
    ticketSize: SIZE,
    minTokensPerTicket: minPerTicket,
    minTickets: 2,
    maxTickets: 50,
    commitEnd: now + 120n,
    executeEnd: now + 120n + 3600n,
  },
)
check('A round opens', id === 1n)

// Three buyers, each with a vault of their own.
const buyers = await Promise.all([wallet(), wallet(), wallet()])
const vaults = await Promise.all(
  buyers.map(async (w) => {
    const signature = await w.signMessage({ message: sdk.vaultMessage(chainId, shoal) })
    return sdk.vaultFromSignature(signature, chainId, shoal)
  }),
)
const counts = [3, 2, 1]
for (let i = 0; i < 3; i++) {
  const tickets = await sdk.readTickets(publicClient, shoal, id)
  const commitments = sdk.nextCommitments(vaults[i]!, id, tickets, counts[i]!)
  await sdk.buyTickets({ publicClient, wallet: buyers[i]!, shoal }, id, commitments, SIZE)
}
// The first buyer comes back for one more: the next ticket number is found.
{
  const tickets = await sdk.readTickets(publicClient, shoal, id)
  await sdk.buyTickets({ publicClient, wallet: buyers[0]!, shoal }, id, sdk.nextCommitments(vaults[0]!, id, tickets, 1), SIZE)
}
let round = await sdk.readRound(publicClient, shoal, id)
check('Seven tickets are sold', round.tickets === 7 && round.state === 'Open')

// The same wallet signs again and gets the same vault: nothing to back up.
{
  const again = sdk.vaultFromSignature(await buyers[0]!.signMessage({ message: sdk.vaultMessage(chainId, shoal) }), chainId, shoal)
  check('Signing again gives the same vault', again.master === vaults[0]!.master)
}

await test.increaseTime({ seconds: 121 })
await test.mine({ blocks: 1 })
const anyone = await wallet()
await sdk.execute({ publicClient, wallet: anyone, shoal }, id)
round = await sdk.readRound(publicClient, shoal, id)
check(
  'One buy through OpenFour',
  round.state === 'Bought' && round.tokensPerTicket >= minPerTicket,
  `${formatUnits(round.tokensPerTicket, token.decimals)} ${token.symbol} per ticket, ${formatEther(round.backPerTicket)} BNB back`,
)

// Claims: through a relayer, to fresh addresses that have never held coin.
const relayerWallet = await wallet()
const GIFT = parseEther('0.00002')
const relayCtx = { publicClient, wallet: relayerWallet, shoal, registry: REGISTRY, chainId, feeBps: 100, gift: GIFT, coverGas: false }
// The same relayer when its fee must also pay for gas, as a real one does.
const GAS_PRICE = 50_000_000n
const paidCtx = { ...relayCtx, coverGas: true, gasPrice: GAS_PRICE }
const me = relayerWallet.account.address
const tickets = await sdk.readTickets(publicClient, shoal, id)
const balanceOf = (a: Address) => publicClient.readContract({ address: TOKEN, abi: erc20Abi, functionName: 'balanceOf', args: [a] })
const base = sdk.relayFee(100, round.tokensPerTicket)
// The first claim of each buyer asks for coin for fees on the new address.
const withGift = await sdk.quoteSpend({ ...relayCtx, relayer: me }, round, 'claim', true)
const plain = await sdk.quoteSpend({ ...relayCtx, relayer: me }, round, 'claim', false)
check(
  'The relayer quotes a gift and a fee that covers it',
  withGift.gift === GIFT && withGift.fee > base && withGift.fee <= sdk.maxFee(round, 'claim'),
  `${formatUnits(withGift.fee - base, 18)} tokens for ${formatEther(withGift.gift)} BNB`,
)
check('Without a gift the fee is the plain one', plain.gift === 0n && plain.fee === base)
const fee = base
const gifted: Address[] = []
const plainTo: Address[] = []
const spent = await publicClient.getBalance({ address: me })
const fresh: Address[] = []
for (let i = 0; i < 3; i++) {
  const mine = sdk.findTickets(vaults[i]!, id, tickets)
  check(`Buyer ${i + 1} finds its tickets`, mine.length === (i === 0 ? 4 : counts[i]!))
  for (const [n, t] of mine.entries()) {
    const to = privateKeyToAccount(generatePrivateKey()).address
    fresh.push(to)
    const quote = n === 0 ? withGift : plain
    ;(n === 0 ? gifted : plainTo).push(to)
    const proof = await sdk.proveSpend(t.identity, tickets, { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: me, ...quote }, ARTIFACTS)
    await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, id, 'claim', to, me, quote, proof))
  }
}
check(
  'Fresh addresses hold one share less the plain fee',
  (await Promise.all(plainTo.map(balanceOf))).every((g) => g === round.tokensPerTicket - plain.fee),
  `${plainTo.length} addresses`,
)
check(
  'Gifted addresses hold one share less the larger fee',
  (await Promise.all(gifted.map(balanceOf))).every((g) => g === round.tokensPerTicket - withGift.fee),
  `${gifted.length} addresses`,
)
const coin = await Promise.all(gifted.map((a) => publicClient.getBalance({ address: a })))
check(
  'Gifted addresses hold coin for fees, never having been funded by their owner',
  coin.every((c) => c === GIFT + round.backPerTicket),
)
check('The relayer holds its fees', (await balanceOf(me)) === plain.fee * BigInt(plainTo.length) + withGift.fee * BigInt(gifted.length))
{
  // The tokens taken for the gifts sell on OpenFour for more than the gifts cost.
  const extra = (withGift.fee - base) * BigInt(gifted.length)
  const worth = await sdk.estimateSell(publicClient, REGISTRY, TOKEN, extra, me)
  check(
    'What the relayer took for the gifts is worth more than the gifts',
    worth !== null && worth > GIFT * BigInt(gifted.length),
    worth === null ? 'no price' : `${formatEther(worth)} BNB for ${formatEther(GIFT * BigInt(gifted.length))} BNB`,
  )
  void spent
}

// What a relayer must refuse.
{
  const t = sdk.findTickets(vaults[0]!, id, tickets)[0]!
  const to = privateKeyToAccount(generatePrivateKey()).address
  const proof = await sdk.proveSpend(t.identity, tickets, { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: relayerWallet.account.address, fee }, ARTIFACTS)
  const refused = async (name: string, mutate: (r: sdk.RelayRequest) => sdk.RelayRequest) => {
    const req = mutate(sdk.relayRequest(chainId, shoal, id, 'claim', to, relayerWallet.account.address, { fee, gift: 0n }, proof))
    const err = await sdk.relay(relayCtx, req).then(
      () => null,
      (e: Error) => e,
    )
    check(`The relayer refuses ${name}`, err instanceof sdk.RelayRefused, err?.message ?? 'it was sent')
  }
  await refused('a spent ticket', (r) => r)
  await refused('a changed recipient', (r) => ({ ...r, to: deployer.account.address }))
  await refused('a lowered fee', (r) => ({ ...r, fee: '0' }))
  await refused('another chain', (r) => ({ ...r, chainId: 1 }))
  await refused('a gift the proof does not sign', (r) => ({ ...r, gift: GIFT.toString() }))
  {
    // A proof that signs a gift but a fee too small to pay for it.
    const cheap = await sdk.proveSpend(t.identity, tickets, { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: me, fee, gift: GIFT }, ARTIFACTS)
    const err = await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, id, 'claim', to, me, { fee, gift: GIFT }, cheap)).then(
      () => null,
      (e: Error) => e,
    )
    check('The relayer refuses a gift the fee does not cover', err instanceof sdk.RelayRefused && /cover/.test(err.message), err?.message ?? 'it was sent')
    const big = await sdk.relay(relayCtx, { ...sdk.relayRequest(chainId, shoal, id, 'claim', to, me, { fee, gift: GIFT * 2n }, cheap) }).then(
      () => null,
      (e: Error) => e,
    )
    check('The relayer refuses a gift above its limit', big instanceof sdk.RelayRefused && /more than/.test(big.message), big?.message ?? 'it was sent')
  }
  await refused('a refund of a bought round', (r) => ({ ...r, action: 'refund' }))

  // A relayer whose fee must pay for its gas.
  const paid = await sdk.quoteSpend({ ...paidCtx, relayer: me }, round, 'claim', false)
  const gasWei = 420_000n * GAS_PRICE
  const worthOfExtra = await sdk.estimateSell(publicClient, REGISTRY, TOKEN, paid.fee - base, me)
  check(
    'A relayer that pays its own gas asks for the gas on top',
    paid.fee > base && worthOfExtra !== null && worthOfExtra * 100n >= gasWei * 95n,
    `${formatUnits(paid.fee - base, 18)} tokens for ${formatEther(gasWei)} BNB of gas`,
  )
  const low = await sdk.relay(paidCtx, sdk.relayRequest(chainId, shoal, id, 'claim', to, me, { fee, gift: 0n }, proof)).then(
    () => null,
    (e: Error) => e,
  )
  check('It refuses a fee that does not cover the gas', low instanceof sdk.RelayRefused && /cost of sending/.test(low.message), low?.message ?? 'it was sent')
  const noMargin = await sdk.estimateSell(publicClient, REGISTRY, TOKEN, round.tokensPerTicket, me)
  if (noMargin !== null) {
    // A gift priced at exactly its value, without the relayer's margin.
    const bare = base + (GIFT * round.tokensPerTicket) / noMargin + 1n
    const p = await sdk.proveSpend(t.identity, tickets, { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: me, fee: bare, gift: GIFT }, ARTIFACTS)
    const err = await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, id, 'claim', to, me, { fee: bare, gift: GIFT }, p)).then(
      () => null,
      (e: Error) => e,
    )
    check('It refuses a gift paid for without the margin', err instanceof sdk.RelayRefused && /cover the gift/.test(err.message), err?.message ?? 'it was sent')
  }
  const dust = { ...round, tokensPerTicket: 1000n }
  const tooSmall = await sdk.quoteSpend({ ...paidCtx, relayer: me }, dust, 'claim', false).then(
    () => null,
    (e: Error) => e,
  )
  check('It does not serve a round whose tickets cannot pay for the gas', tooSmall instanceof sdk.RelayRefused, tooSmall?.message ?? 'it quoted')
  const dustRefund = await sdk.quoteSpend({ ...paidCtx, relayer: me }, { ...round, ticketSize: 100n }, 'refund', false).then(
    () => null,
    (e: Error) => e,
  )
  check('Nor a refund of a ticket smaller than the gas', dustRefund instanceof sdk.RelayRefused)
}

// A disclosure: buyer 1 opens one ticket to an auditor, and only that one.
{
  const mine = sdk.findTickets(vaults[0]!, id, tickets)
  const d = await sdk.disclose(publicClient, chainId, shoal, vaults[0]!, id, mine[1]!.n, 'for the auditor')
  const r = await sdk.checkDisclosure(publicClient, chainId, shoal, sdk.parseDisclosure(JSON.stringify(d)))
  check(
    'A disclosure shows who paid for the ticket and where its payout went',
    r.payer === buyers[0]!.account.address && r.index === mine[1]!.index && fresh.includes(r.paidTo) && r.paidAs === 'claim',
  )
  const other = sdk.spendNullifier(mine[0]!.identity, chainId, shoal, id)
  check('It opens that ticket only', !JSON.stringify(d).includes(other.toString()) && d.ticketSecret !== sdk.ticketSeed(vaults[0]!, id, mine[0]!.n))
  const fake = await sdk.checkDisclosure(publicClient, chainId, shoal, { ...d, ticketSecret: `0x${'ab'.repeat(32)}` }).then(
    () => null,
    (e: Error) => e,
  )
  check('A made-up ticket secret is refused', fake !== null && /no such ticket/.test(fake.message))
  const elsewhere = await sdk.checkDisclosure(publicClient, chainId, shoal, { ...d, chainId: 1 }).then(
    () => null,
    (e: Error) => e,
  )
  check('A disclosure for another network is refused', elsewhere !== null)
}

// A backer pass, checked by the contract, and bound to its holder.
{
  const t = sdk.findTickets(vaults[1]!, id, tickets)[0]!
  const holder = fresh[4]!
  const pass = await sdk.provePass(t.identity, tickets, { chainId, shoal, round: id, label: 'holders-chat', holder }, ARTIFACTS)
  const parsed = sdk.parsePass(JSON.stringify(pass))
  const ok = await publicClient.readContract({ address: shoal, abi: sdk.shoalAbi, functionName: 'isBacker', args: [id, sdk.proofFromJson(parsed.proof)] })
  check('The contract accepts a backer pass', ok === true)
  const forged = { ...sdk.proofFromJson(parsed.proof), message: BigInt(deployer.account.address) }
  const bad = await publicClient.readContract({ address: shoal, abi: sdk.shoalAbi, functionName: 'isBacker', args: [id, forged] })
  check('A pass presented by someone else is refused', bad === false)
  check('The pass checks off-chain too', await sdk.verifyOffchain(sdk.proofFromJson(parsed.proof)))
}

// A round that fails for another reason: enough tickets, from too few wallets.
{
  const t0 = (await publicClient.getBlock()).timestamp
  const r3 = await sdk.createRound(
    { publicClient, wallet: creator, shoal },
    { token: TOKEN, ticketSize: SIZE, minTokensPerTicket: 1n, minTickets: 2, maxTickets: 50, commitEnd: t0 + 60n, executeEnd: t0 + 60n + 3600n, maxPerWallet: 3, minWallets: 3 },
  )
  await sdk.buyTickets({ publicClient, wallet: buyers[0]!, shoal }, r3.id, sdk.nextCommitments(vaults[0]!, r3.id, [], 3), SIZE)
  await sdk.buyTickets({ publicClient, wallet: buyers[1]!, shoal }, r3.id, sdk.nextCommitments(vaults[1]!, r3.id, [], 2), SIZE)
  await test.increaseTime({ seconds: 61 })
  await test.mine({ blocks: 1 })
  const r = await sdk.readRound(publicClient, shoal, r3.id)
  check('A round that too few wallets paid into fails, however many tickets it sold', r.state === 'Failed' && r.tickets === 5 && r.wallets === 2 && r.minWallets === 3)
}

// A second round that fails: too few tickets. Refund through the relayer.
{
  const t0 = (await publicClient.getBlock()).timestamp
  const r2 = await sdk.createRound(
    { publicClient, wallet: creator, shoal },
    {
      token: TOKEN,
      ticketSize: SIZE,
      minTokensPerTicket: 1n,
      minTickets: 5,
      maxTickets: 50,
      commitEnd: t0 + 60n,
      executeEnd: t0 + 60n + 3600n,
    },
  )
  await sdk.buyTickets({ publicClient, wallet: buyers[2]!, shoal }, r2.id, sdk.nextCommitments(vaults[2]!, r2.id, [], 1), SIZE)
  await test.increaseTime({ seconds: 61 })
  await test.mine({ blocks: 1 })
  const state = (await sdk.readRound(publicClient, shoal, r2.id)).state
  check('A round with too few tickets fails', state === 'Failed')
  const t2 = await sdk.readTickets(publicClient, shoal, r2.id)
  const mine = sdk.findTickets(vaults[2]!, r2.id, t2)
  const to = privateKeyToAccount(generatePrivateKey()).address
  const rfee = sdk.relayFee(100, SIZE)
  {
    // A recipient that burns gas when it is paid must not cost the relayer more than its limit.
    const a = artifact('Burner', 'Mocks')
    const hash = await creator.deployContract({ abi: a.abi, bytecode: a.bytecode.object as `0x${string}`, account: creator.account, chain: creator.chain } as never)
    const burner = (await publicClient.waitForTransactionReceipt({ hash })).contractAddress!
    const p = await sdk.proveSpend(
      mine[0]!.identity,
      t2,
      { chainId, shoal, round: r2.id, action: sdk.ACTION_REFUND, to: burner, relayer: relayerWallet.account.address, fee: rfee },
      ARTIFACTS,
    )
    const before = await publicClient.getBalance({ address: relayerWallet.account.address })
    const err = await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, r2.id, 'refund', burner, relayerWallet.account.address, { fee: rfee, gift: 0n }, p)).then(
      () => null,
      (e: Error) => e,
    )
    check(
      'The relayer refuses a recipient that burns gas, and spends nothing on it',
      err instanceof sdk.RelayRefused && /more gas/.test(err.message) && (await publicClient.getBalance({ address: relayerWallet.account.address })) === before,
      err?.message ?? 'it was sent',
    )
  }
  const early = await sdk.disclose(publicClient, chainId, shoal, vaults[2]!, r2.id, mine[0]!.n).then(
    () => null,
    (e: Error) => e,
  )
  check('A ticket that is not paid out cannot be disclosed', early !== null && /not paid out/.test(early.message))
  const proof = await sdk.proveSpend(
    mine[0]!.identity,
    t2,
    { chainId, shoal, round: r2.id, action: sdk.ACTION_REFUND, to, relayer: relayerWallet.account.address, fee: rfee },
    ARTIFACTS,
  )
  await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, r2.id, 'refund', to, relayerWallet.account.address, { fee: rfee, gift: 0n }, proof))
  check('Its single ticket is paid back', (await publicClient.getBalance({ address: to })) === SIZE - rfee)
  const back = await sdk.checkDisclosure(publicClient, chainId, shoal, await sdk.disclose(publicClient, chainId, shoal, vaults[2]!, r2.id, mine[0]!.n))
  check('A disclosure of a refunded ticket shows the refund', back.paidAs === 'refund' && back.paidTo === to && back.payer === buyers[2]!.account.address)
}

// The audit anyone can run.
for (const rid of [1n, 2n]) {
  const { checks } = await sdk.auditRound(publicClient, shoal, rid)
  for (const c of checks) check(`Audit of round ${rid}: ${c.name}`, c.ok, c.detail)
}

// What a holder's page reads to learn which tickets are paid out: the round's public events, not one question per ticket.
for (const rid of [1n, 2n]) {
  const r = await sdk.readRound(publicClient, shoal, rid)
  const paid = await sdk.readPayouts(publicClient, shoal, r)
  const same = await Promise.all(
    [...paid].map(async ([n, to]) => (await publicClient.readContract({ address: shoal, abi: sdk.shoalAbi, functionName: 'paidTo', args: [rid, n] })) === to),
  )
  check(
    `Round ${rid}: its events name every paid-out ticket and where it went`,
    paid.size === r.spent && (rid !== 1n || r.spent > 0) && same.every(Boolean),
    `${paid.size} of ${r.spent}`,
  )
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
