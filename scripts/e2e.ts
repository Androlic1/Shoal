// The whole story against a local copy of BNB Chain with the live OpenFour:
// open a round, three wallets buy tickets, one buy through OpenFour, private
// claims through a relayer, a backer pass, and the public audit.
//   anvil --fork-url <bsc rpc>   (in another terminal, or let scripts/e2e.sh start it)
//   RPC=http://127.0.0.1:8545 TOKEN=0x... npx tsx scripts/e2e.ts
import { createPublicClient, createTestClient, createWalletClient, erc20Abi, formatEther, formatUnits, http, parseEther, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'
import { deployShoal } from './lib/deploy.js'

const RPC = process.env.RPC ?? 'http://127.0.0.1:8545'
const TOKEN = process.env.TOKEN as Address
const REGISTRY = (process.env.REGISTRY ?? '0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94') as Address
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
check('OpenFour quotes the round\'s buy', estimate !== null, estimate ? `${formatUnits(estimate, token.decimals)} ${token.symbol} for 6 tickets` : '')
const minPerTicket = ((estimate ?? 6n) / 6n) * 90n / 100n // 10% under the quote

const now = (await publicClient.getBlock()).timestamp
const creator = await wallet()
const { id } = await sdk.createRound({ publicClient, wallet: creator, shoal }, {
  token: TOKEN, ticketSize: SIZE, minTokensPerTicket: minPerTicket, minTickets: 2, maxTickets: 50, commitEnd: now + 120n, executeEnd: now + 120n + 3600n,
})
check('A round opens', id === 1n)

// Three buyers, each with a vault of their own.
const buyers = await Promise.all([wallet(), wallet(), wallet()])
const vaults = await Promise.all(buyers.map(async (w) => {
  const signature = await w.signMessage({ message: sdk.vaultMessage(chainId, shoal) })
  return sdk.vaultFromSignature(signature, chainId, shoal)
}))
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
check('One buy through OpenFour', round.state === 'Bought' && round.tokensPerTicket >= minPerTicket, `${formatUnits(round.tokensPerTicket, token.decimals)} ${token.symbol} per ticket, ${formatEther(round.nativeBackPerTicket)} BNB back`)

// Claims: through a relayer, to fresh addresses that have never held coin.
const relayerWallet = await wallet()
const relayCtx = { publicClient, wallet: relayerWallet, shoal, chainId, feeBps: 100 }
const tickets = await sdk.readTickets(publicClient, shoal, id)
const balanceOf = (a: Address) => publicClient.readContract({ address: TOKEN, abi: erc20Abi, functionName: 'balanceOf', args: [a] })
const fee = sdk.relayFee(100, round.tokensPerTicket)
const fresh: Address[] = []
for (let i = 0; i < 3; i++) {
  const mine = sdk.findTickets(vaults[i]!, id, tickets)
  check(`Buyer ${i + 1} finds its tickets`, mine.length === (i === 0 ? 4 : counts[i]!))
  for (const t of mine) {
    const to = privateKeyToAccount(generatePrivateKey()).address
    fresh.push(to)
    const proof = await sdk.proveSpend(t.identity, tickets, { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: relayerWallet.account.address, fee }, ARTIFACTS)
    await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, id, 'claim', to, relayerWallet.account.address, fee, proof))
  }
}
const got = await Promise.all(fresh.map(balanceOf))
check('Every fresh address holds one share less the fee', got.every((g) => g === round.tokensPerTicket - fee), `${fresh.length} addresses`)
check('The relayer holds its fees', (await balanceOf(relayerWallet.account.address)) === fee * 7n)

// What a relayer must refuse.
{
  const t = sdk.findTickets(vaults[0]!, id, tickets)[0]!
  const to = privateKeyToAccount(generatePrivateKey()).address
  const proof = await sdk.proveSpend(t.identity, tickets, { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: relayerWallet.account.address, fee }, ARTIFACTS)
  const refused = async (name: string, mutate: (r: sdk.RelayRequest) => sdk.RelayRequest) => {
    const req = mutate(sdk.relayRequest(chainId, shoal, id, 'claim', to, relayerWallet.account.address, fee, proof))
    const err = await sdk.relay(relayCtx, req).then(() => null, (e: Error) => e)
    check(`The relayer refuses ${name}`, err instanceof sdk.RelayRefused, err?.message ?? 'it was sent')
  }
  await refused('a spent ticket', (r) => r)
  await refused('a changed recipient', (r) => ({ ...r, to: deployer.account.address }))
  await refused('a lowered fee', (r) => ({ ...r, fee: '0' }))
  await refused('another chain', (r) => ({ ...r, chainId: 1 }))
  await refused('a refund of a bought round', (r) => ({ ...r, action: 'refund' }))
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

// A second round that fails: too few tickets. Refund through the relayer.
{
  const t0 = (await publicClient.getBlock()).timestamp
  const r2 = await sdk.createRound({ publicClient, wallet: creator, shoal }, {
    token: TOKEN, ticketSize: SIZE, minTokensPerTicket: 1n, minTickets: 5, maxTickets: 50, commitEnd: t0 + 60n, executeEnd: t0 + 60n + 3600n,
  })
  await sdk.buyTickets({ publicClient, wallet: buyers[2]!, shoal }, r2.id, sdk.nextCommitments(vaults[2]!, r2.id, [], 1), SIZE)
  await test.increaseTime({ seconds: 61 })
  await test.mine({ blocks: 1 })
  const state = (await sdk.readRound(publicClient, shoal, r2.id)).state
  check('A round with too few tickets fails', state === 'Failed')
  const t2 = await sdk.readTickets(publicClient, shoal, r2.id)
  const mine = sdk.findTickets(vaults[2]!, r2.id, t2)
  const to = privateKeyToAccount(generatePrivateKey()).address
  const rfee = sdk.relayFee(100, SIZE)
  const proof = await sdk.proveSpend(mine[0]!.identity, t2, { chainId, shoal, round: r2.id, action: sdk.ACTION_REFUND, to, relayer: relayerWallet.account.address, fee: rfee }, ARTIFACTS)
  await sdk.relay(relayCtx, sdk.relayRequest(chainId, shoal, r2.id, 'refund', to, relayerWallet.account.address, rfee, proof))
  check('Its single ticket is paid back', (await publicClient.getBalance({ address: to })) === SIZE - rfee)
}

// The audit anyone can run.
for (const rid of [1n, 2n]) {
  const { checks } = await sdk.auditRound(publicClient, shoal, rid)
  for (const c of checks) check(`Audit of round ${rid}: ${c.name}`, c.ok, c.detail)
}

console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
