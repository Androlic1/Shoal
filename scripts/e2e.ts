// The whole story against a local copy of BNB Chain with the live OpenFour:
// open a round, three wallets buy tickets, one buy through OpenFour, private
// claims through a relayer, a backer pass, a failed round paid back to its
// wallets, and the public audit.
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
  withGift.gift === GIFT && withGift.fee > base && withGift.fee <= sdk.maxFee(round),
  `${formatUnits(withGift.fee - base, 18)} tokens for ${formatEther(withGift.gift)} BNB`,
)
check('Without a gift the fee is the plain one', plain.gift === 0n && plain.fee === base)
const fee = base
const gifted: Address[] = []
const plainTo: Address[] = []
const spent = await publicClient.getBalance({ address: me })
const fresh: Address[] = []
{
  // A recipient that burns gas when it is paid must not cost the relayer more than its limit.
  const a = artifact('Burner', 'Mocks')
  const hash = await creator.deployContract({ abi: a.abi, bytecode: a.bytecode.object as `0x${string}`, account: creator.account, chain: creator.chain } as never)
  const burner = (await publicClient.waitForTransactionReceipt({ hash })).contractAddress!
  const t = sdk.findTickets(vaults[2]!, id, tickets)[0]!
  const p = await sdk.proveSpend(t.identity, tickets, { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to: burner, relayer: me, ...withGift }, ARTIFACTS)
  const before = await publicClient.getBalance({ address: me })
  const err = await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, id, 'claim', burner, me, withGift, p)).then(
    () => null,
    (e: Error) => e,
  )
  check(
    'The relayer refuses a recipient that burns gas, and spends nothing on it',
    err instanceof sdk.RelayRefused && /more gas/.test(err.message) && (await publicClient.getBalance({ address: me })) === before,
    err?.message ?? 'it was sent',
  )
}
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
  await refused('a refund, which is not its to send', (r) => ({ ...r, action: 'refund' }) as unknown as sdk.RelayRequest)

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
}

// A disclosure: buyer 1 opens one ticket to an auditor, and only that one.
{
  const mine = sdk.findTickets(vaults[0]!, id, tickets)
  const d = await sdk.disclose(publicClient, chainId, shoal, vaults[0]!, id, mine[1]!.n, 'for the auditor')
  const r = await sdk.checkDisclosure(publicClient, chainId, shoal, sdk.parseDisclosure(JSON.stringify(d)))
  check('A disclosure shows who paid for the ticket and where its payout went', r.payer === buyers[0]!.account.address && r.index === mine[1]!.index && fresh.includes(r.paidTo))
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

// A second round that fails: too few tickets. Each wallet is paid back to itself, by a call anyone may send.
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
  await sdk.buyTickets({ publicClient, wallet: buyers[1]!, shoal }, r2.id, sdk.nextCommitments(vaults[1]!, r2.id, [], 2), SIZE)
  const refusedBy = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: Error) => e,
    )
  const tooEarly = await refusedBy(sdk.refund({ publicClient, wallet: buyers[2]!, shoal }, r2.id))
  check('Nothing is paid back while tickets are still sold', tooEarly !== null && /WrongState/.test(tooEarly.message), tooEarly?.message.split('\n')[0] ?? 'it was sent')
  await test.increaseTime({ seconds: 61 })
  await test.mine({ blocks: 1 })
  const state = (await sdk.readRound(publicClient, shoal, r2.id)).state
  check('A round with too few tickets fails', state === 'Failed')
  const payer = buyers[2]!.account.address
  const other = buyers[1]!.account.address
  const stranger = await wallet()
  check(
    'The contract tells what each wallet can take back',
    (await sdk.ticketsBoughtBy(publicClient, shoal, r2.id, payer)) === 1 && (await sdk.ticketsBoughtBy(publicClient, shoal, r2.id, other)) === 2,
  )

  // A stranger sends the refund of a wallet that paid: the money goes to that wallet, not to the sender.
  const heldBefore = await publicClient.getBalance({ address: shoal })
  const payerBefore = await publicClient.getBalance({ address: payer })
  const strangerBefore = await publicClient.getBalance({ address: stranger.account.address })
  await sdk.refund({ publicClient, wallet: stranger, shoal }, r2.id, payer)
  check(
    'A refund sent by anyone pays the wallet that bought the ticket, in full',
    (await publicClient.getBalance({ address: payer })) === payerBefore + SIZE &&
      (await publicClient.getBalance({ address: stranger.account.address })) < strangerBefore &&
      (await publicClient.getBalance({ address: shoal })) === heldBefore - SIZE,
  )
  check('The wallet has nothing left to take back', (await sdk.ticketsBoughtBy(publicClient, shoal, r2.id, payer)) === 0)
  const twice = await refusedBy(sdk.refund({ publicClient, wallet: buyers[2]!, shoal }, r2.id))
  check('A wallet is not paid back twice', twice !== null && /NothingToRefund/.test(twice.message), twice?.message.split('\n')[0] ?? 'it was sent')
  const nothing = await refusedBy(sdk.refund({ publicClient, wallet: stranger, shoal }, r2.id))
  check('A wallet that bought nothing is paid nothing', nothing !== null && /NothingToRefund/.test(nothing.message), nothing?.message.split('\n')[0] ?? 'it was sent')

  // The other wallet takes its own two tickets back, and the round holds nothing more.
  const otherBefore = await publicClient.getBalance({ address: other })
  const hash = await sdk.refund({ publicClient, wallet: buyers[1]!, shoal }, r2.id)
  const receipt = await publicClient.getTransactionReceipt({ hash })
  check(
    'A wallet takes its own tickets back, all at once',
    (await publicClient.getBalance({ address: other })) === otherBefore + 2n * SIZE - receipt.gasUsed * receipt.effectiveGasPrice &&
      (await publicClient.getBalance({ address: shoal })) === heldBefore - 3n * SIZE,
  )
  const after = await sdk.readRound(publicClient, shoal, r2.id)
  check('Every ticket of the failed round is paid back', after.spent === after.tickets && after.tickets === 3)

  // A refund is not a relayer's business, and a failed round has nothing to disclose.
  const t2 = await sdk.readTickets(publicClient, shoal, r2.id)
  const mine = sdk.findTickets(vaults[2]!, r2.id, t2)
  const noProof = { merkleTreeDepth: 1n, merkleTreeRoot: 1n, nullifier: 1n, message: 1n, scope: 1n, points: [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n] } as sdk.Proof
  const asRefund = { ...sdk.relayRequest(chainId, shoal, r2.id, 'claim', payer, me, { fee: 0n, gift: 0n }, noProof), action: 'refund' } as unknown as sdk.RelayRequest
  const relayed = await refusedBy(sdk.relay(relayCtx, asRefund))
  check('The relayer sends no refunds', relayed instanceof sdk.RelayRefused && /claims only/.test(relayed.message), relayed?.message ?? 'it was sent')
  const early = await refusedBy(sdk.disclose(publicClient, chainId, shoal, vaults[2]!, r2.id, mine[0]!.n))
  check('A ticket that was never claimed cannot be disclosed', early !== null && /not claimed/.test(early.message))
  const opened = await refusedBy(
    sdk.checkDisclosure(publicClient, chainId, shoal, {
      kind: 'shoal-disclosure',
      version: 1,
      chainId,
      shoal,
      round: r2.id.toString(),
      ticketSecret: sdk.ticketSeed(vaults[2]!, r2.id, mine[0]!.n),
      note: '',
    }),
  )
  check('A disclosure of a failed round is refused: who was paid back is public', opened !== null && /failed/.test(opened.message))
}

// A round for invited wallets only, which keeps its shares back for ten minutes after its buy.
{
  const refusedBy = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: Error) => e,
    )
  const first = (e: Error | null) => e?.message.split('\n')[0] ?? 'it went through'
  const DELAY = 600
  const t0 = (await publicClient.getBlock()).timestamp
  const terms = { token: TOKEN, ticketSize: SIZE, minTokensPerTicket: 1n, minTickets: 2, maxTickets: 50, commitEnd: t0 + 120n, executeEnd: t0 + 120n + 3600n }
  const [a, b, c] = buyers.map((w) => w.account.address) as [Address, Address, Address]
  const tooLong = await refusedBy(sdk.createRound({ publicClient, wallet: creator, shoal }, { ...terms, claimDelay: sdk.MAX_CLAIM_DELAY + 1 }))
  check('A claim delay over thirty days is refused', tooLong !== null && /BadTimes/.test(tooLong.message), first(tooLong))
  const tooFew = await refusedBy(sdk.createRound({ publicClient, wallet: creator, shoal }, { ...terms, maxPerWallet: 2, minWallets: 3, invited: [a, b] }))
  check('A list shorter than the fewest wallets the round needs is refused', tooFew !== null && /TooFewInvited/.test(tooFew.message), first(tooFew))

  const r4 = await sdk.createRound({ publicClient, wallet: creator, shoal }, { ...terms, claimDelay: DELAY, invited: [a, b, a] })
  let r = await sdk.readRound(publicClient, shoal, r4.id)
  check('A round opens with a list and a claim delay', r.invited === 2 && r.claimDelay === DELAY && r.claimsOpenAt === 0n)
  const named = (
    await publicClient.getContractEvents({
      address: shoal,
      abi: sdk.shoalAbi,
      eventName: 'Invited',
      args: { id: r4.id },
      fromBlock: (await publicClient.getTransactionReceipt({ hash: r4.hash })).blockNumber,
    })
  ).flatMap((l) => l.args.wallets ?? [])
  check('The list can be read from the events', named.includes(a) && named.includes(b) && !named.includes(c))
  check(
    'The contract tells who is invited',
    (await sdk.isInvited(publicClient, shoal, r4.id, a)) && (await sdk.isInvited(publicClient, shoal, r4.id, b)) && !(await sdk.isInvited(publicClient, shoal, r4.id, c)),
  )
  await sdk.buyTickets({ publicClient, wallet: buyers[0]!, shoal }, r4.id, sdk.nextCommitments(vaults[0]!, r4.id, [], 2), SIZE)
  const out = await refusedBy(
    sdk.buyTickets({ publicClient, wallet: buyers[2]!, shoal }, r4.id, sdk.nextCommitments(vaults[2]!, r4.id, await sdk.readTickets(publicClient, shoal, r4.id), 1), SIZE),
  )
  check('A wallet that is not invited cannot buy a ticket', out !== null && /NotInvited/.test(out.message), first(out))
  const meddle = await refusedBy(sdk.invite({ publicClient, wallet: buyers[2]!, shoal }, r4.id, [c]))
  check('Only the opener adds to the list', meddle !== null && /NotTheOpener/.test(meddle.message), first(meddle))
  const closeIt = await refusedBy(sdk.invite({ publicClient, wallet: creator, shoal }, 1n, [c]))
  check('A round that is not selling tickets takes no list', closeIt !== null && /WrongState/.test(closeIt.message), first(closeIt))
  await sdk.invite({ publicClient, wallet: creator, shoal }, r4.id, [c])
  await sdk.buyTickets({ publicClient, wallet: buyers[2]!, shoal }, r4.id, sdk.nextCommitments(vaults[2]!, r4.id, await sdk.readTickets(publicClient, shoal, r4.id), 1), SIZE)
  r = await sdk.readRound(publicClient, shoal, r4.id)
  check('The opener invites one more wallet, and it buys', r.invited === 3 && r.tickets === 3 && r.wallets === 2)

  await test.increaseTime({ seconds: 121 })
  await test.mine({ blocks: 1 })
  await sdk.execute({ publicClient, wallet: anyone, shoal }, r4.id)
  r = await sdk.readRound(publicClient, shoal, r4.id)
  check('After the buy the round says when its claims open', r.state === 'Bought' && r.claimsOpenAt === r.boughtAt + BigInt(DELAY) && r.boughtAt > 0n)

  const all = await sdk.readTickets(publicClient, shoal, r4.id)
  const mine = sdk.findTickets(vaults[0]!, r4.id, all)
  const to = privateKeyToAccount(generatePrivateKey()).address
  const direct = await sdk.proveSpend(mine[0]!.identity, all, { chainId, shoal, round: r4.id, action: sdk.ACTION_CLAIM, to }, ARTIFACTS)
  const zero = '0x0000000000000000000000000000000000000000' as Address
  const early = await refusedBy(sdk.claim({ publicClient, wallet: buyers[0]!, shoal }, { id: r4.id, proof: direct, to, relayer: zero, fee: 0n }))
  check('A claim sent from a wallet is refused before claims open', early !== null && /ClaimsNotOpen/.test(early.message), first(early))
  const q = await sdk.quoteSpend({ ...relayCtx, relayer: me }, r, 'claim', false)
  check('The relayer names the time in its quote', q.opensAt === Number(r.claimsOpenAt))
  const to2 = privateKeyToAccount(generatePrivateKey()).address
  const relayed = await sdk.proveSpend(
    mine[1]!.identity,
    all,
    { chainId, shoal, round: r4.id, action: sdk.ACTION_CLAIM, to: to2, relayer: me, fee: q.fee, gift: q.gift },
    ARTIFACTS,
  )
  const req = sdk.relayRequest(chainId, shoal, r4.id, 'claim', to2, me, q, relayed)
  const held = await refusedBy(sdk.relay(relayCtx, req))
  check('The relayer does not send a claim before claims open', held instanceof sdk.ClaimsNotOpen && held.opensIn > 0 && held.opensIn <= DELAY, held?.message ?? 'it was sent')
  check('It takes the same claim to hold until then', (await sdk.relay(relayCtx, req, true)) === '0x')
  const forged = await refusedBy(sdk.relay(relayCtx, { ...req, to }, true))
  check('It does not take one the proof does not sign', forged instanceof sdk.RelayRefused && /does not sign/.test(forged.message), forged?.message ?? 'it was taken')
  const pass = await sdk.provePass(mine[0]!.identity, all, { chainId, shoal, round: r4.id, label: 'early', holder: to }, ARTIFACTS)
  check(
    'A backer pass does not wait for claims to open',
    (await publicClient.readContract({ address: shoal, abi: sdk.shoalAbi, functionName: 'isBacker', args: [r4.id, sdk.proofFromJson(pass.proof)] })) === true,
  )

  // One second before the time, and then at it.
  const now = (await publicClient.getBlock()).timestamp
  await test.setNextBlockTimestamp({ timestamp: r.claimsOpenAt - 1n })
  await test.mine({ blocks: 1 })
  const still = await refusedBy(sdk.relay(relayCtx, req))
  check('One second before the time the relayer still waits', still instanceof sdk.ClaimsNotOpen && now < r.claimsOpenAt, still?.message ?? 'it was sent')
  await test.setNextBlockTimestamp({ timestamp: r.claimsOpenAt })
  await test.mine({ blocks: 1 })
  await sdk.claim({ publicClient, wallet: buyers[0]!, shoal }, { id: r4.id, proof: direct, to, relayer: zero, fee: 0n })
  await sdk.relay(relayCtx, req)
  check('Once claims open, the direct claim and the relayed one both pay', (await balanceOf(to)) === r.tokensPerTicket && (await balanceOf(to2)) === r.tokensPerTicket - q.fee)

  // The observer measures a claim of such a round from the time its claims opened, not from its buy.
  await test.increaseTime({ seconds: 7200 })
  await test.mine({ blocks: 1 })
  const theirs = sdk.findTickets(vaults[2]!, r4.id, all)
  const to3 = privateKeyToAccount(generatePrivateKey()).address
  const late = await sdk.proveSpend(theirs[0]!.identity, all, { chainId, shoal, round: r4.id, action: sdk.ACTION_CLAIM, to: to3 }, ARTIFACTS)
  await sdk.claim({ publicClient, wallet: anyone, shoal }, { id: r4.id, proof: late, to: to3, relayer: zero, fee: 0n })
  const seen = await sdk.observe(publicClient, shoal, r4.id)
  const soon = (addr: Address) => seen.receivers.find((x) => x.address.toLowerCase() === addr.toLowerCase())?.clues.find((cl) => cl.kind === 'soon-after-the-buy')
  const s1 = soon(to)
  const s2 = soon(to2)
  check(
    'The observer marks the claims made as claims opened, and says it is the opening they follow',
    s1?.kind === 'soon-after-the-buy' && s1.held === true && s1.seconds < 60 && s2?.kind === 'soon-after-the-buy' && s2.held === true,
  )
  check('A claim two hours after the opening is not marked by its time', seen.receivers.length === 3 && soon(to3) === undefined)
}

// The audit anyone can run.
for (const rid of [1n, 2n, 4n]) {
  const { checks } = await sdk.auditRound(publicClient, shoal, rid)
  for (const c of checks) check(`Audit of round ${rid}: ${c.name}`, c.ok, c.detail)
}

// What a holder's page reads to learn which tickets are claimed: the round's public events, not one question per ticket.
// A failed round has no claims, whatever was paid back.
for (const rid of [1n, 2n, 3n]) {
  const r = await sdk.readRound(publicClient, shoal, rid)
  const paid = await sdk.readPayouts(publicClient, shoal, r)
  const same = await Promise.all(
    [...paid].map(async ([n, to]) => (await publicClient.readContract({ address: shoal, abi: sdk.shoalAbi, functionName: 'paidTo', args: [rid, n] })) === to),
  )
  check(
    `Round ${rid}: its events name every claimed ticket and where it went`,
    paid.size === (r.state === 'Bought' ? r.spent : 0) && (rid !== 1n || r.spent > 0) && same.every(Boolean),
    `${paid.size} of ${r.state === 'Bought' ? r.spent : 0}`,
  )
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
