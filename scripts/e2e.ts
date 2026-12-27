// The whole story against a local copy of BNB Chain with the live OpenFour:
// open a round, three wallets buy tickets, one buy through OpenFour, private
// claims through a relayer, a backer pass, a failed round paid back to its
// wallets, two sealed launches bound to a roster, and the public audit.
//   anvil --fork-url <bsc rpc>   (in another terminal, or let scripts/e2e.sh start it)
//   RPC=http://127.0.0.1:8545 TOKEN=0x... npx tsx scripts/e2e.ts
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  erc20Abi,
  formatEther,
  formatUnits,
  http,
  isAddress,
  parseAbi,
  parseEther,
  type Address,
  type Hex,
  type WalletClient,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'
import { artifact, deployShoal } from './lib/deploy.js'
import { sealOnLocalCopy } from './lib/sealed.js'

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
{
  // The quote is reckoned from what the round paid, never from the price of the moment: someone buys the
  // token on OpenFour, its price moves, and the relayer still names the same fee and the same gift.
  const buyer = await wallet()
  const core = await publicClient.readContract({ address: REGISTRY, abi: parseAbi(['function openFourCore() view returns (address)']), functionName: 'openFourCore' })
  const before = await sdk.estimateSell(publicClient, REGISTRY, TOKEN, round.tokensPerTicket, me)
  await publicClient.waitForTransactionReceipt({
    hash: await buyer.writeContract({
      address: core,
      abi: parseAbi(['function buyByBudget(address token, uint256 maxPayAmount, uint256 minAmountOut, uint256 options, bytes proof) payable']),
      functionName: 'buyByBudget',
      args: [TOKEN, parseEther('0.2'), 0n, 0n, '0x'],
      value: parseEther('0.2'),
    }),
  })
  const after = await sdk.estimateSell(publicClient, REGISTRY, TOKEN, round.tokensPerTicket, me)
  const again = await sdk.quoteSpend({ ...relayCtx, relayer: me }, round, 'claim', true)
  check(
    'After the price of the token moves, the relayer quotes the same fee and the same gift',
    before !== null && after !== null && after > before && again.fee === withGift.fee && again.gift === withGift.gift,
    before !== null && after !== null ? `a share sold for ${formatEther(before)} BNB, now ${formatEther(after)}` : 'no price',
  )
  const paid = round.ticketSize - round.backPerTicket
  check(
    "The gift is charged at the round's own price with a quarter on top",
    withGift.fee - base === (GIFT * 12_500n * round.tokensPerTicket + (paid * 10_000n - 1n)) / (paid * 10_000n),
  )
}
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
  const spentOnTicket = round.ticketSize - round.backPerTicket
  check(
    "A relayer that pays its own gas asks for the gas on top, at the round's own price with a quarter on top",
    paid.fee - base === (gasWei * 12_500n * round.tokensPerTicket + (spentOnTicket * 10_000n - 1n)) / (spentOnTicket * 10_000n) && worthOfExtra !== null && worthOfExtra >= gasWei,
    `${formatUnits(paid.fee - base, 18)} tokens for ${formatEther(gasWei)} BNB of gas`,
  )
  const low = await sdk.relay(paidCtx, sdk.relayRequest(chainId, shoal, id, 'claim', to, me, { fee, gift: 0n }, proof)).then(
    () => null,
    (e: Error) => e,
  )
  check('It refuses a fee that does not cover the gas', low instanceof sdk.RelayRefused && /cost of sending/.test(low.message), low?.message ?? 'it was sent')
  const noMargin = await sdk.estimateSell(publicClient, REGISTRY, TOKEN, round.tokensPerTicket, me)
  if (noMargin !== null) {
    // The quote never follows the price, so what guards the relayer is this check when it sends: the tokens
    // above its own part must sell now for the coin it lays out. One token short of that is refused.
    const bare = base + (GIFT * round.tokensPerTicket) / noMargin - 1n
    const p = await sdk.proveSpend(t.identity, tickets, { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: me, fee: bare, gift: GIFT }, ARTIFACTS)
    const err = await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, id, 'claim', to, me, { fee: bare, gift: GIFT }, p)).then(
      () => null,
      (e: Error) => e,
    )
    check('It refuses a gift whose tokens sell now for less than the gift', err instanceof sdk.RelayRefused && /cover the gift/.test(err.message), err?.message ?? 'it was sent')
  }
  // A round that spent less on a ticket than one claim costs in gas.
  const dust = { ...round, ticketSize: round.backPerTicket + 10n ** 13n }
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

// A round by private invitation that pays its shares in three parts, ten minutes apart.
let partsRound = 0n
{
  const refusedBy = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: Error) => e,
    )
  const first = (e: Error | null) => e?.message.split('\n')[0] ?? 'it went through'
  const zero = '0x0000000000000000000000000000000000000000' as Address
  const fresh = () => privateKeyToAccount(generatePrivateKey()).address
  const GAP = 600
  const t0 = (await publicClient.getBlock()).timestamp
  const terms = { token: TOKEN, ticketSize: SIZE, minTokensPerTicket: 1n, minTickets: 2, maxTickets: 50, commitEnd: t0 + 300n, executeEnd: t0 + 300n + 3600n }
  const opener = { publicClient, wallet: creator, shoal }
  const [a, b, c] = buyers.map((w) => w.account.address) as [Address, Address, Address]
  const ctxOf = (i: number) => ({ publicClient, wallet: buyers[i]!, shoal })

  const nine = await refusedBy(sdk.createRound(opener, { ...terms, parts: 9, partInterval: GAP }))
  check('More than eight parts are refused', nine !== null && /BadSchedule/.test(nine.message), first(nine))
  const noGap = await refusedBy(sdk.createRound(opener, { ...terms, parts: 2, partInterval: 0 }))
  check('Several parts with no time between them are refused', noGap !== null && /BadSchedule/.test(noGap.message), first(noGap))
  const tooLong = await refusedBy(sdk.createRound(opener, { ...terms, parts: 8, partInterval: 60 * 86_400 }))
  check('A release longer than a year is refused', tooLong !== null && /BadSchedule/.test(tooLong.message), first(tooLong))

  // The second and third buyers send the opener a code; the first is named by address.
  const codes = [1, 2].map((i) => sdk.invitationCode(sdk.invitationIdentity(vaults[i]!).commitment))
  // A code is written in digits and all the letters, so the two characters an address begins with can turn up in
  // one by chance. What makes it no address is its form: nothing that reads a list of wallets takes it for one.
  check(
    'An invitation code is not an address and reads back to its commitment',
    codes.every((code, k) => {
      const asWallets = sdk.parseWallets(code)
      return (
        !isAddress(code, { strict: false }) &&
        asWallets.wallets.length === 0 &&
        asWallets.bad.length === 1 &&
        sdk.parseInvitationCode(code) === sdk.invitationIdentity(vaults[k + 1]!).commitment
      )
    }),
  )
  const short = await refusedBy(sdk.createRound(opener, { ...terms, maxPerWallet: 3, minWallets: 3, invitations: [sdk.parseInvitationCode(codes[0]!)] }))
  check('Fewer invitations than the fewest wallets the round needs are refused', short !== null && /TooFewInvited/.test(short.message), first(short))
  const r5 = await sdk.createRound(opener, {
    ...terms,
    maxPerWallet: 3,
    minWallets: 2,
    parts: 3,
    partInterval: GAP,
    invited: [a],
    invitations: [sdk.parseInvitationCode(codes[0]!)],
  })
  partsRound = r5.id
  let r = await sdk.readRound(publicClient, shoal, r5.id)
  check('A round opens with parts, a wallet by address and a private invitation', r.parts === 3 && r.partInterval === GAP && r.invited === 1 && r.invitations === 1)
  await sdk.invitePrivately(opener, r5.id, [sdk.parseInvitationCode(codes[1]!)])
  const meddle = await refusedBy(sdk.invitePrivately(ctxOf(2), r5.id, [12345n]))
  check('Only the opener gives out private invitations', meddle !== null && /NotTheOpener/.test(meddle.message), first(meddle))
  const listed = await sdk.readInvitations(publicClient, shoal, r5.id)
  r = await sdk.readRound(publicClient, shoal, r5.id)
  check(
    'The opener gives out one more while tickets are sold, and the round lists both codes and no wallet for them',
    r.invitations === 2 && listed.length === 2 && listed[0] === sdk.invitationIdentity(vaults[1]!).commitment && listed[1] === sdk.invitationIdentity(vaults[2]!).commitment,
  )
  check('A wallet invited privately is not on the list of addresses', !(await sdk.isInvited(publicClient, shoal, r5.id, b)) && (await sdk.isInvited(publicClient, shoal, r5.id, a)))

  const next = async (i: number, n: number) => sdk.nextCommitments(vaults[i]!, r5.id, await sdk.readTickets(publicClient, shoal, r5.id), n)
  const invitationOf = (i: number, wallet: Address, commitments: bigint[], list = listed) =>
    sdk.proveInvitation(sdk.invitationIdentity(vaults[i]!), list, { chainId, shoal, round: r5.id, wallet, commitments }, ARTIFACTS)
  await sdk.buyTickets(ctxOf(0), r5.id, await next(0, 2), SIZE)
  const plain = await refusedBy(sdk.buyTickets(ctxOf(1), r5.id, await next(1, 1), SIZE))
  check('Without its proof the privately invited wallet is refused', plain !== null && /NotInvited/.test(plain.message), first(plain))
  const mineB = await next(1, 1)
  const proofB = await invitationOf(1, b, mineB)
  const lifted = await refusedBy(sdk.buyTicketsInvited(ctxOf(2), r5.id, mineB, proofB, SIZE))
  check('A proof seen before it is mined is of no use to another wallet', lifted !== null && /WrongMessage/.test(lifted.message), first(lifted))
  const swapped = await refusedBy(sdk.buyTicketsInvited(ctxOf(1), r5.id, await next(1, 2), proofB, SIZE))
  check('Nor for other tickets than the ones it names', swapped !== null && /WrongMessage/.test(swapped.message), first(swapped))
  const outsider = await wallet()
  const noKey = await refusedBy(
    sdk.proveInvitation(
      sdk.invitationIdentity(sdk.randomVault(chainId, shoal)),
      listed,
      { chainId, shoal, round: r5.id, wallet: outsider.account.address, commitments: mineB },
      ARTIFACTS,
    ),
  )
  check('Someone who holds no listed invitation cannot make the proof', noKey !== null && /not among/.test(noKey.message), first(noKey))
  await sdk.buyTicketsInvited(ctxOf(1), r5.id, mineB, proofB, SIZE)
  const mark = sdk.invitationNullifier(sdk.invitationIdentity(vaults[1]!), chainId, shoal, r5.id)
  check(
    'The invitation is used: the round shows a wallet and a mark, and the mark is not on the list',
    (await sdk.invitationUsedBy(publicClient, shoal, r5.id, mark))?.toLowerCase() === b.toLowerCase() && !listed.includes(mark),
  )
  // Handed on: the same invitation key, used from the third buyer's wallet.
  const handed = await next(2, 1)
  const second = await refusedBy(sdk.buyTicketsInvited(ctxOf(2), r5.id, handed, await invitationOf(1, c, handed), SIZE))
  check('An invitation serves one wallet in a round', second !== null && /InvitationAlreadyUsed/.test(second.message), first(second))
  const more = await next(1, 2)
  await sdk.buyTicketsInvited(ctxOf(1), r5.id, more, await invitationOf(1, b, more), SIZE)
  const over = await next(1, 1)
  const fourth = await refusedBy(sdk.buyTicketsInvited(ctxOf(1), r5.id, over, await invitationOf(1, b, over), SIZE))
  check('The same wallet uses its invitation again, up to the limit for one wallet and no further', fourth !== null && /WalletLimit/.test(fourth.message), first(fourth))
  const mineC = await next(2, 1)
  await sdk.buyTicketsInvited(ctxOf(2), r5.id, mineC, await invitationOf(2, c, mineC), SIZE)
  r = await sdk.readRound(publicClient, shoal, r5.id)
  check('Three wallets hold six tickets: one by address, two by invitation', r.tickets === 6 && r.wallets === 3)

  await test.increaseTime({ seconds: 301 })
  await test.mine({ blocks: 1 })
  await sdk.execute({ publicClient, wallet: anyone, shoal }, r5.id)
  r = await sdk.readRound(publicClient, shoal, r5.id)
  const shares = [0, 1, 2].map((part) => sdk.partShare(r, part))
  check(
    'The share comes in three equal parts, the last with the remainder, and they are the whole share',
    shares[0]!.tokens === r.tokensPerTicket / 3n &&
      shares[0]!.tokens === shares[1]!.tokens &&
      shares.reduce((x, y) => x + y.tokens, 0n) === r.tokensPerTicket &&
      shares.reduce((x, y) => x + y.back, 0n) === r.backPerTicket,
  )
  const onChain = await Promise.all([0, 1, 2].map((part) => publicClient.readContract({ address: shoal, abi: sdk.shoalAbi, functionName: 'partShare', args: [r5.id, part] })))
  check(
    'The contract says the same',
    onChain.every(([tokens, back], part) => tokens === shares[part]!.tokens && back === shares[part]!.back),
  )
  check(
    'Each part opens ten minutes after the one before',
    [0, 1, 2].every((part) => sdk.partOpensAt(r, part) === r.boughtAt + BigInt(part * GAP)),
  )

  const all = await sdk.readTickets(publicClient, shoal, r5.id)
  const ticket = sdk.findTickets(vaults[1]!, r5.id, all)[0]!
  const marks = [0, 1, 2].map((part) => sdk.spendNullifier(ticket.identity, chainId, shoal, r5.id, part))
  check('The three parts of one ticket carry three different marks', new Set(marks).size === 3)
  const pass = await sdk.provePass(ticket.identity, all, { chainId, shoal, round: r5.id, label: 'parts', holder: b }, ARTIFACTS)
  check(
    'A backer pass works as in any round, whatever has been claimed',
    (await publicClient.readContract({ address: shoal, abi: sdk.shoalAbi, functionName: 'isBacker', args: [r5.id, sdk.proofFromJson(pass.proof)] })) === true,
  )

  // Part one, through the relayer with a gift, to a new address.
  const tos = [fresh(), fresh(), fresh()]
  const q0 = await sdk.quoteSpend({ ...relayCtx, relayer: me }, r, 'claim', true, 0)
  check('The relayer prices a part against the part, not the whole share', q0.fee <= sdk.maxFee(r, 0) && sdk.maxFee(r, 0) === shares[0]!.tokens / 10n && q0.opensAt === undefined)
  const p0 = await sdk.proveSpend(ticket.identity, all, { chainId, shoal, round: r5.id, action: sdk.ACTION_CLAIM, part: 0, to: tos[0]!, relayer: me, ...q0 }, ARTIFACTS)
  check('The proof carries the mark foretold for that part', p0.nullifier === marks[0])
  await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, r5.id, 'claim', tos[0]!, me, q0, p0, 0))
  check(
    'Part one lands on its address, less the fee, with coin for fees',
    (await balanceOf(tos[0]!)) === shares[0]!.tokens - q0.fee && (await publicClient.getBalance({ address: tos[0]! })) >= q0.gift,
  )
  const wrongPart = await refusedBy(sdk.relay(relayCtx, { ...sdk.relayRequest(chainId, shoal, r5.id, 'claim', tos[0]!, me, q0, p0, 0), part: 1 }, true))
  check(
    'The relayer refuses a proof offered for another part',
    wrongPart instanceof sdk.RelayRefused && /another part/.test(wrongPart.message),
    wrongPart?.message ?? 'it was taken',
  )
  const noPart = await refusedBy(sdk.relay(relayCtx, { ...sdk.relayRequest(chainId, shoal, r5.id, 'claim', tos[0]!, me, q0, p0, 0), part: 3 }, true))
  check('And a part the round does not have', noPart instanceof sdk.RelayRefused && /no such part/.test(noPart.message), noPart?.message ?? 'it was taken')

  // Part two before its time.
  const q1 = await sdk.quoteSpend({ ...relayCtx, relayer: me }, r, 'claim', false, 1)
  check('The quote for a later part names the time it opens', q1.opensAt === Number(sdk.partOpensAt(r, 1)))
  const p1 = await sdk.proveSpend(ticket.identity, all, { chainId, shoal, round: r5.id, action: sdk.ACTION_CLAIM, part: 1, to: tos[1]!, relayer: me, ...q1 }, ARTIFACTS)
  const req1 = sdk.relayRequest(chainId, shoal, r5.id, 'claim', tos[1]!, me, q1, p1, 1)
  const early = await refusedBy(sdk.relay(relayCtx, req1))
  check('The relayer does not send part two before its time', early instanceof sdk.ClaimsNotOpen && early.opensIn > 0 && early.opensIn <= GAP, early?.message ?? 'it was sent')
  check('It takes the claim to hold until then', (await sdk.relay(relayCtx, req1, true)) === '0x' && (await sdk.requestOpensIn(relayCtx, req1)) > 0)
  const direct1 = await sdk.proveSpend(ticket.identity, all, { chainId, shoal, round: r5.id, action: sdk.ACTION_CLAIM, part: 1, to: tos[1]! }, ARTIFACTS)
  const earlyDirect = await refusedBy(sdk.claim({ publicClient, wallet: anyone, shoal }, { id: r5.id, part: 1, proof: direct1, to: tos[1]!, relayer: zero, fee: 0n }))
  check('The contract refuses it too, from any wallet', earlyDirect !== null && /ClaimsNotOpen/.test(earlyDirect.message), first(earlyDirect))
  const asPartOne = await refusedBy(sdk.claim({ publicClient, wallet: anyone, shoal }, { id: r5.id, part: 0, proof: direct1, to: tos[1]!, relayer: zero, fee: 0n }))
  check('A proof made for part two cannot take part one a second time', asPartOne !== null && /WrongScope/.test(asPartOne.message), first(asPartOne))
  const notYet = await refusedBy(sdk.disclose(publicClient, chainId, shoal, vaults[1]!, r5.id, ticket.n))
  check('A ticket with parts still to claim cannot be disclosed: its secret would give them away', notYet !== null && /all its parts/.test(notYet.message), first(notYet))

  await test.setNextBlockTimestamp({ timestamp: sdk.partOpensAt(r, 1) })
  await test.mine({ blocks: 1 })
  await sdk.relay(relayCtx, req1)
  const again = await refusedBy(sdk.relay(relayCtx, req1))
  check(
    'Part two is paid at its time, once',
    (await balanceOf(tos[1]!)) === shares[1]!.tokens - q1.fee && again instanceof sdk.RelayRefused && /TicketAlreadySpent/.test(again.message),
  )
  const direct2 = await sdk.proveSpend(ticket.identity, all, { chainId, shoal, round: r5.id, action: sdk.ACTION_CLAIM, part: 2, to: tos[2]! }, ARTIFACTS)
  const early2 = await refusedBy(sdk.claim({ publicClient, wallet: anyone, shoal }, { id: r5.id, part: 2, proof: direct2, to: tos[2]!, relayer: zero, fee: 0n }))
  check('Part three still waits', early2 !== null && /ClaimsNotOpen/.test(early2.message), first(early2))
  await test.setNextBlockTimestamp({ timestamp: sdk.partOpensAt(r, 2) })
  await test.mine({ blocks: 1 })
  await sdk.claim({ publicClient, wallet: anyone, shoal }, { id: r5.id, part: 2, proof: direct2, to: tos[2]!, relayer: zero, fee: 0n })
  const got = await Promise.all(tos.map((to) => balanceOf(to)))
  check(
    'Three addresses hold the three parts of one ticket: together its whole share, less the fees',
    got[2] === shares[2]!.tokens && got.reduce((x, y) => x + y, 0n) === r.tokensPerTicket - q0.fee - q1.fee,
    got.map((g) => formatUnits(g, token.decimals)).join(' + '),
  )
  const paid = await sdk.readPayouts(publicClient, shoal, await sdk.readRound(publicClient, shoal, r5.id))
  check("The round's events give each mark its address, and nothing else joins the three", marks.every((m, part) => paid.get(m) === tos[part]) && paid.size === 3)

  const d = await sdk.disclose(publicClient, chainId, shoal, vaults[1]!, r5.id, ticket.n, 'all parts')
  const shown = await sdk.checkDisclosure(publicClient, chainId, shoal, sdk.parseDisclosure(JSON.stringify(d)))
  check(
    'Once every part is claimed, a disclosure shows who paid and where each part went',
    shown.payer === b && shown.parts.length === 3 && shown.parts.every((to, part) => to === tos[part]) && shown.paidTo === tos[0],
  )

  // The first buyer holds two tickets and sends three claims to one address: two of part one, one of part two.
  const theirs = sdk.findTickets(vaults[0]!, r5.id, all)
  const one = fresh()
  for (const [t, part] of [
    [0, 0],
    [1, 0],
    [0, 1],
  ] as const) {
    const proof = await sdk.proveSpend(theirs[t]!.identity, all, { chainId, shoal, round: r5.id, action: sdk.ACTION_CLAIM, part, to: one }, ARTIFACTS)
    await sdk.claim({ publicClient, wallet: anyone, shoal }, { id: r5.id, part, proof, to: one, relayer: zero, fee: 0n })
  }
  r = await sdk.readRound(publicClient, shoal, r5.id)
  const perPart = await Promise.all([0, 1, 2].map((part) => publicClient.readContract({ address: shoal, abi: sdk.shoalAbi, functionName: 'partSpent', args: [r5.id, part] })))
  check('The round counts six claims, part by part', r.spent === 6 && perPart.join(',') === '3,2,1' && sdk.claimsInAll(r) === 18)
  const seen = await sdk.observe(publicClient, shoal, r5.id)
  const at = (addr: Address) => seen.receivers.find((x) => x.address.toLowerCase() === addr.toLowerCase())
  check(
    'The observer treats the parts as separate receivers and says nothing on chain joins them',
    seen.parts !== null &&
      /nothing on the chain says which claims are parts of one ticket/.test(seen.parts) &&
      tos.every((to) => at(to)?.tickets === 1 && at(to)?.claims === 1 && at(to)?.linkedTo === null),
  )
  check(
    'An address that took three claims is counted with the two tickets that explain them',
    at(one)?.claims === 3 && at(one)?.tickets === 2 && at(one)?.clues.some((cl) => cl.kind === 'several-tickets') === true,
  )
  const lateMark = at(tos[1]!)?.clues.find((cl) => cl.kind === 'soon-after-the-buy')
  check(
    'A part claimed as it opened is marked by its time, measured from its own opening',
    lateMark?.kind === 'soon-after-the-buy' && lateMark.held === true && lateMark.seconds < 120,
  )
}

// Two sealed launches bound to a roster, with real invitation proofs. On this copy the Core is told to take
// creations signed by a local key and the Registry is given the SealedOpening module with a preset of its own.
let rosterRound = 0n
{
  const refusedBy = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: Error) => e,
    )
  const first = (e: Error | null) => e?.message.split('\n')[0] ?? 'it went through'
  const signer = await wallet()
  const liveCore = await publicClient.readContract({ address: REGISTRY, abi: sdk.registryAbi, functionName: 'openFourCore' })
  const live = await publicClient.readContract({ address: liveCore, abi: sdk.coreAbi, functionName: 'tokens', args: [TOKEN] })
  const sealedSet = await sealOnLocalCopy({ publicClient, test, chain, rpc: RPC }, deployer, { registry: REGISTRY, shoal, basePreset: live[2], signer: signer.account.address })
  const rosters = sealedSet.rosters
  const creation = await sdk.readCreationTerms(publicClient, REGISTRY, sealedSet.presetId)
  check(
    'The sealed-opening preset is open on this copy, and the Core takes the local signer',
    creation.presetOpen && creation.signer.toLowerCase() === signer.account.address.toLowerCase(),
  )
  const sign = (raw: Hex) => signer.signMessage({ account: signer.account, message: { raw } })
  const amounts = { presetId: sealedSet.presetId, maxSupply: live[6], saleAmount: live[7], raiseAmount: live[8] }

  // Twelve people each make a code from their own ticket key and send it to the keeper, who is not the opener.
  const keeper = await wallet()
  const opener = await wallet()
  const members = await Promise.all(Array.from({ length: 12 }, () => wallet()))
  const keysOf = await Promise.all(members.map(async (w) => sdk.vaultFromSignature(await w.signMessage({ message: sdk.vaultMessage(chainId, shoal) }), chainId, shoal)))
  const codes = keysOf.map((v) => sdk.invitationCode(sdk.invitationIdentity(v).commitment))
  const commitments = codes.map((c) => sdk.parseInvitationCode(c))
  const kept = { publicClient, wallet: keeper, rosters }
  const made = await sdk.createRoster(kept, 'Early members')
  const roster = made.id
  // In two calls, seven and then five: the roster has had two roots, and both were its whole list at some moment.
  await sdk.addMembers(kept, roster, commitments.slice(0, 7))
  const rootOfSeven = (await sdk.readRoster(publicClient, rosters, roster))!.root
  await sdk.addMembers(kept, roster, commitments.slice(7))
  let listed = await sdk.readRoster(publicClient, rosters, roster)
  check(
    'A keeper opens a roster and adds twelve members by their codes',
    listed !== null &&
      listed.id === 1n &&
      listed.name === 'Early members' &&
      listed.keeper.toLowerCase() === keeper.account.address.toLowerCase() &&
      listed.size === 12 &&
      listed.root !== 0n,
  )
  check(
    'The roster lists the codes in the order they were added, and names no wallet',
    (await sdk.readRosterMembers(publicClient, rosters, roster, 5)).every((c, i) => c === commitments[i]) && (await sdk.readRosters(publicClient, rosters)).length === 1,
  )
  check(
    'A code on the roster is a member; another is not',
    (await sdk.isRosterMember(publicClient, rosters, roster, commitments[3]!)) &&
      !(await sdk.isRosterMember(publicClient, rosters, roster, sdk.invitationIdentity(sdk.randomVault(chainId, shoal)).commitment)),
  )
  check(
    'The roster remembers every root it has had',
    rootOfSeven !== listed!.root && (await sdk.wasRosterRoot(publicClient, rosters, roster, rootOfSeven)) && (await sdk.wasRosterRoot(publicClient, rosters, roster, listed!.root)),
  )
  const meddle = await refusedBy(sdk.addMembers({ publicClient, wallet: opener, rosters }, roster, [12345n]))
  check('Only the keeper adds members', meddle !== null && /NotTheKeeper/.test(meddle.message), first(meddle))
  const twice = await refusedBy(sdk.addMembers(kept, roster, [commitments[0]!]))
  check('A code is on a roster once', twice !== null, first(twice))

  // The token, bound to the roster when it is created.
  const openerCtx = { publicClient, wallet: opener }
  const tokenTerms = (symbol: string, bound: bigint) => ({ ...amounts, name: `Roster ${symbol}`, symbol, sealedFor: 86_400, roster: bound })
  const own = await sdk.createRoster({ publicClient, wallet: opener, rosters }, "The opener's own")
  const selfKept = await refusedBy(sdk.createSealedToken(openerCtx, creation, tokenTerms('OWN', own.id), sign))
  check('A token cannot be bound to a roster its opener keeps', selfKept !== null, first(selfKept))
  const nowhere = await refusedBy(sdk.createSealedToken(openerCtx, creation, tokenTerms('NONE', 99n), sign))
  check('Nor to a roster that does not exist', nowhere !== null, first(nowhere))

  const SIZE_R = parseEther('0.002')
  // Room for the thirteen members the roster comes to, at three tickets each.
  const MOST = 39
  const ours = { publicClient, wallet: opener, shoal }
  const moduleErrors = (e: Error | null) => e?.message ?? ''
  /// A token bound to the roster, and its price for a full round, asked as if the seal were over.
  const launchToken = async (symbol: string) => {
    const { token } = await sdk.createSealedToken(openerCtx, creation, tokenTerms(symbol, roster), sign)
    const sealed = (await sdk.readSealedLaunch(publicClient, REGISTRY, token, shoal))!
    const quote = await sdk.estimateOpeningBuy(publicClient, REGISTRY, token, sealed, SIZE_R * BigInt(MOST), shoal)
    return { token, sealed, quote }
  }
  const roundTerms = async (token: Address, quote: bigint | null) => {
    const t = (await publicClient.getBlock()).timestamp
    return {
      token,
      ticketSize: SIZE_R,
      minTokensPerTicket: quote ? ((quote / BigInt(MOST)) * 90n) / 100n : 1n,
      minTickets: 30,
      maxTickets: MOST,
      maxPerWallet: 3,
      minWallets: 10,
      // A round for a roster sells for ten minutes after it is named.
      commitEnd: t + 900n,
      executeEnd: t + 900n + 3600n,
      claimDelay: 0,
      parts: 2,
      partInterval: 3600,
    }
  }
  /// The first ten members take three tickets each, every one with a proof that it holds a code on the round's list.
  const membersBuy = async (id: bigint) => {
    const list = await sdk.readInvitations(publicClient, shoal, id)
    for (let i = 0; i < 10; i++) {
      const w = members[i]!
      const mine = sdk.nextCommitments(keysOf[i]!, id, await sdk.readTickets(publicClient, shoal, id), 3)
      const proof = await sdk.proveInvitation(sdk.invitationIdentity(keysOf[i]!), list, { chainId, shoal, round: id, wallet: w.account.address, commitments: mine }, ARTIFACTS)
      await sdk.buyTicketsInvited({ publicClient, wallet: w, shoal }, id, mine, proof, SIZE_R)
    }
  }
  const close = async () => {
    await test.increaseTime({ seconds: 905 })
    await test.mine({ blocks: 1 })
  }

  // --- the first launch: the round carries the roster, and buys.
  {
    const { token, sealed, quote } = await launchToken('RSTA')
    check(
      'A sealed token is created bound to the roster, on the Rosters contract its module names',
      sealed.roster === roster &&
        sealed.rosters?.toLowerCase() === rosters.toLowerCase() &&
        sealed.rosterRoot === 0n &&
        sealed.opener.toLowerCase() === opener.account.address.toLowerCase() &&
        sealed.rules &&
        sealed.endRule,
    )
    check(
      'OpenFour gives no price for the sealed token, and the opening price is still read for a token bound to a roster',
      (await sdk.estimateBuy(publicClient, REGISTRY, token, SIZE_R * BigInt(MOST), shoal)) === null && quote !== null && quote > 0n,
      quote ? `${formatUnits(quote / BigInt(MOST), 18)} a ticket in a full round` : '',
    )
    const terms = await roundTerms(token, quote)
    const list = await sdk.rosterInvitations(publicClient, rosters, roster, terms.minWallets)
    check(
      "The round's list is read from the roster: every code, in order, in one transaction",
      list.invitations.length === 12 && list.first.length === 12 && list.more.length === 0,
    )
    // What the opener might try: the roster's codes and one wallet of their own by address; the roster's codes and one more code.
    const withWallet = await sdk.createRound(ours, { ...terms, invited: [opener.account.address], invitations: list.invitations })
    let launch = await sdk.readLaunch(publicClient, REGISTRY, shoal, token)
    const byAddress = await refusedBy(sdk.nameOpeningRound(ours, sealed.module, withWallet.id))
    check(
      'A round that also invites a wallet by address cannot be named, and the launch says why',
      byAddress !== null &&
        /OpeningRoundInvitesByAddress/.test(moduleErrors(byAddress)) &&
        launch?.candidate === null &&
        launch.unfit?.round.id === withWallet.id &&
        /no wallet by address/.test(launch.unfit.why),
      first(byAddress),
    )
    const padded = await sdk.createRound(ours, { ...terms, invitations: [...list.invitations, sdk.invitationIdentity(sdk.randomVault(chainId, shoal)).commitment] })
    const notTheList = await refusedBy(sdk.nameOpeningRound(ours, sealed.module, padded.id))
    launch = await sdk.readLaunch(publicClient, REGISTRY, shoal, token)
    check(
      "A round with the roster's codes and one more cannot be named either",
      notTheList !== null &&
        /OpeningRoundIsNotTheRoster/.test(moduleErrors(notTheList)) &&
        launch?.candidate === null &&
        launch.unfit?.round.id === padded.id &&
        /every code the roster has now/.test(launch.unfit.why),
      first(notTheList),
    )
    const round = await sdk.createRound(ours, { ...terms, invitations: list.invitations })
    rosterRound = round.id
    launch = await sdk.readLaunch(publicClient, REGISTRY, shoal, token)
    check("A round with exactly the roster's codes is the one that can be named", launch?.candidate?.id === round.id)
    await sdk.nameOpeningRound(ours, sealed.module, round.id)
    const named = (await sdk.readSealedLaunch(publicClient, REGISTRY, token, shoal))!
    check(
      "The token names the round and keeps the root of its list, which is the roster's",
      named.openingRound === round.id && named.rosterRoot === listed!.root && named.rosterRoot === (await sdk.readInvitationRoot(publicClient, shoal, round.id)),
    )
    const outsider = await wallet()
    const plain = await refusedBy(
      sdk.buyTickets({ publicClient, wallet: outsider, shoal }, round.id, sdk.nextCommitments(sdk.randomVault(chainId, shoal), round.id, [], 1), SIZE_R),
    )
    check('A wallet that holds no code of the roster cannot take a ticket', plain !== null && /NotInvited/.test(plain.message), first(plain))
    const noKey = await refusedBy(
      sdk.proveInvitation(
        sdk.invitationIdentity(sdk.randomVault(chainId, shoal)),
        await sdk.readInvitations(publicClient, shoal, round.id),
        { chainId, shoal, round: round.id, wallet: outsider.account.address, commitments: [1n] },
        ARTIFACTS,
      ),
    )
    check('Nor make the proof of a member', noKey !== null && /not among/.test(noKey.message), first(noKey))
    await membersBuy(round.id)
    const filled = await sdk.readRound(publicClient, shoal, round.id)
    check(
      'Ten members take thirty tickets with their proofs, from ten wallets the roster does not name',
      filled.tickets === 30 && filled.wallets === 10 && filled.invited === 0 && filled.invitations === 12,
    )
    await close()
    await sdk.execute(ours, round.id)
    const bought = await sdk.readRound(publicClient, shoal, round.id)
    const after = (await sdk.readSealedLaunch(publicClient, REGISTRY, token, shoal))!
    check(
      'The round buys, and the launch is open',
      bought.state === 'Bought' && bought.tokensPerTicket >= bought.minTokensPerTicket && after.opened,
      `${formatUnits(bought.tokensPerTicket, 18)} a ticket`,
    )
  }

  // --- the second launch: the roster has grown by one member; the opener adds a code of their own after the
  // round is named, and the round does not buy.
  {
    const late = await wallet()
    const lateKey = sdk.vaultFromSignature(await late.signMessage({ message: sdk.vaultMessage(chainId, shoal) }), chainId, shoal)
    await sdk.addMembers(kept, roster, [sdk.invitationIdentity(lateKey).commitment])
    listed = await sdk.readRoster(publicClient, rosters, roster)
    const { token, sealed, quote } = await launchToken('RSTB')
    const terms = await roundTerms(token, quote)
    const list = await sdk.rosterInvitations(publicClient, rosters, roster, terms.minWallets)
    // What an opener might try: the roster as it was before its newest member, and a round too small for all thirteen.
    const stale = await sdk.createRound(ours, { ...terms, invitations: list.invitations.slice(0, 12) })
    const leftOut = await refusedBy(sdk.nameOpeningRound(ours, sealed.module, stale.id))
    const staleRoot = await sdk.readInvitationRoot(publicClient, shoal, stale.id)
    const seen = await sdk.readLaunch(publicClient, REGISTRY, shoal, token)
    check(
      'A round with the roster as it was, its newest member left out, cannot be named',
      leftOut !== null &&
        /OpeningRoundIsNotTheRoster/.test(moduleErrors(leftOut)) &&
        (await sdk.wasRosterRoot(publicClient, rosters, roster, staleRoot)) &&
        seen?.candidate === null &&
        /earlier moment/.test(seen.unfit?.why ?? ''),
      first(leftOut),
    )
    const cramped = await sdk.createRound(ours, { ...terms, maxTickets: 38, invitations: list.invitations })
    const noRoom = await refusedBy(sdk.nameOpeningRound(ours, sealed.module, cramped.id))
    check(
      'Nor a round with one ticket too few for every member to take three',
      noRoom !== null &&
        /OpeningRoundHasNoRoomForTheRoster/.test(moduleErrors(noRoom)) &&
        /13 members at 3 tickets each need 39/.test((await sdk.readLaunch(publicClient, REGISTRY, shoal, token))?.unfit?.why ?? ''),
      first(noRoom),
    )
    const brief = await sdk.createRound(ours, { ...terms, commitEnd: terms.commitEnd - 400n, invitations: list.invitations })
    const tooSoon = await refusedBy(sdk.nameOpeningRound(ours, sealed.module, brief.id))
    check('Nor a round whose sale closes sooner than ten minutes from its naming', tooSoon !== null && /OpeningRoundSellsTooBriefly/.test(moduleErrors(tooSoon)), first(tooSoon))
    const round = await sdk.createRound(ours, { ...terms, invitations: list.invitations })
    await sdk.nameOpeningRound(ours, sealed.module, round.id)
    const named = (await sdk.readSealedLaunch(publicClient, REGISTRY, token, shoal))!
    check(
      'A later launch carries the roster as it has grown: thirteen codes',
      list.invitations.length === 13 && named.openingRound === round.id && named.rosterRoot === listed!.root,
    )
    // Shoal lets a round's opener give out invitations while tickets are sold. The token does not take the list that results.
    await sdk.invitePrivately(ours, round.id, [sdk.invitationIdentity(sdk.randomVault(chainId, shoal)).commitment])
    const changed = await sdk.readInvitationRoot(publicClient, shoal, round.id)
    check(
      'The opener adds one code after naming: the list is no longer the one the token keeps',
      changed !== named.rosterRoot && (await sdk.readRound(publicClient, shoal, round.id)).invitations === 14 && !(await sdk.wasRosterRoot(publicClient, rosters, roster, changed)),
    )
    await membersBuy(round.id)
    await close()
    const refusedBuy = await refusedBy(sdk.execute(ours, round.id))
    const still = (await sdk.readSealedLaunch(publicClient, REGISTRY, token, shoal))!
    check(
      "The round's buy is refused, and the token stays sealed",
      refusedBuy !== null &&
        (await sdk.readRound(publicClient, shoal, round.id)).state !== 'Bought' &&
        !still.opened &&
        (await sdk.estimateBuy(publicClient, REGISTRY, token, SIZE_R, shoal)) === null,
      first(refusedBuy),
    )
    await test.increaseTime({ seconds: 3605 })
    await test.mine({ blocks: 1 })
    const payer = members[0]!.account.address
    const before = await publicClient.getBalance({ address: payer })
    await sdk.refund({ publicClient, wallet: late, shoal }, round.id, payer)
    const failed = await sdk.readRound(publicClient, shoal, round.id)
    check(
      'The round fails when its time to buy runs out, and every ticket is paid back',
      failed.state === 'Failed' && (await publicClient.getBalance({ address: payer })) - before === SIZE_R * 3n,
    )
  }
}

// The audit anyone can run.
for (const rid of [1n, 2n, 4n, partsRound, rosterRound]) {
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
