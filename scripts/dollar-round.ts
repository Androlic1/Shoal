// A round for a token that is priced in a dollar token, not in the chain's
// coin, on a developer-owned OpenFour (a test network, or a local copy of one):
// a test dollar is deployed, a token priced in it is launched on OpenFour, and
// a round with a per-wallet limit takes its tickets, buys and pays out in that
// dollar. Stock Meme tokens are priced in another asset in the same way.
//
//   RPC=<node> REGISTRY=<OpenFour registry> DEPLOYER_KEY_FILE=<file> npx tsx scripts/dollar-round.ts
//
// Optional: SHOAL (else a new one is deployed), DOLLAR (a test dollar already deployed), TOKEN (a token already
// launched in it), BASE_PRESET, SALE_SECONDS (45), OUT (a file for the addresses), SIGNER_KEY_FILE (the key of the
// Core's signer, if its owner named one other than the deployer).
import fs from 'node:fs'
import { createPublicClient, createWalletClient, erc20Abi, formatEther, formatUnits, http, isAddress, parseAbi, parseEther, parseUnits, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'
import { artifact, deployShoal, link } from './lib/deploy.js'
import { creationSigner, launchToken } from './lib/openfour.js'

const need = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`Set ${name}.`)
  return v
}
const RPC = need('RPC')
const REGISTRY = need('REGISTRY') as Address
if (!isAddress(REGISTRY)) throw new Error('REGISTRY must be an address.')
const SALE = BigInt(process.env.SALE_SECONDS ?? 45)
const TICKET = parseUnits('5', 18)
const ARTIFACTS = { base: new URL('../web/public/artifacts', import.meta.url).pathname }

const chainId = await createPublicClient({ transport: http(RPC) }).getChainId()
if (chainId === 56) throw new Error('Not on BNB Chain itself: this launches a test token.')
const chain = { ...bsc, id: chainId, rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const walletOf = (k: Hex) => createWalletClient({ account: privateKeyToAccount(k), chain, transport: http(RPC) })
const owner = walletOf(fs.readFileSync(need('DEPLOYER_KEY_FILE'), 'utf8').trim() as Hex)
const me = owner.account.address
// Who signs token creations for the Core: the deployer, unless the Core's owner named another signer.
const signer = creationSigner(owner, walletOf)
const second = walletOf(generatePrivateKey())
const start = await publicClient.getBalance({ address: me })

let failed = 0
const check = (what: string, ok: boolean, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`)
}
const mined = async (hash: Hex) => {
  const r = await publicClient.waitForTransactionReceipt({ hash })
  if (r.status !== 'success') throw new Error(`Transaction ${hash} failed.`)
  return r
}
const dollarAbi = parseAbi(['function mint(uint256 amount)'])
const registryAbi = parseAbi(['function openFourCore() view returns (address)', 'function getPresetIds() view returns (uint256[])'])
const core = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'openFourCore' })
// Shoal: the one named, or a new one on a local copy.
const SHOAL = (process.env.SHOAL as Address | undefined) ?? (await deployShoal(publicClient, owner, REGISTRY)).shoal
console.log(`Shoal ${SHOAL}`)

// --- the test dollar
let dollar = process.env.DOLLAR as Address | undefined
if (!dollar) {
  const a = artifact('TestDollar')
  const r = await mined(await owner.deployContract({ abi: a.abi, bytecode: link(a, {}) } as never))
  dollar = r.contractAddress as Address
}
console.log(`test dollar ${dollar}`)

// --- a token priced in it
let token = process.env.TOKEN as Address | undefined
if (!token) {
  const ids = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'getPresetIds' })
  const presetId = process.env.BASE_PRESET ? BigInt(process.env.BASE_PRESET) : ids[0]
  if (presetId === undefined) throw new Error('The Registry has no preset.')
  token = await launchToken(publicClient, owner, signer, core, {
    presetId,
    name: process.env.TOKEN_NAME ?? 'Kelp',
    symbol: process.env.TOKEN_SYMBOL ?? 'KELP',
    maxSupply: parseUnits('10000000000', 18),
    saleAmount: parseUnits('8000000000', 18),
    raiseAmount: parseUnits(process.env.RAISE_AMOUNT ?? '18000', 18),
    quoteAsset: dollar,
  })
}
const of = await sdk.readOpenFourToken(publicClient, REGISTRY, token)
const info = await sdk.readToken(publicClient, token)
console.log(`token ${token}`)
check('OpenFour trades the token, priced in the test dollar', of.exists && of.tradable && of.quote?.toLowerCase() === dollar.toLowerCase(), `${of.symbol}, ${of.phase}`)

// --- the round: at most 3 tickets a wallet
const ctx = (wallet: typeof owner) => ({ publicClient, wallet, shoal: SHOAL })
const estimate = await sdk.estimateBuy(publicClient, REGISTRY, token, TICKET * 5n, me)
check('OpenFour quotes the buy in the test dollar', estimate !== null, estimate ? `${formatUnits(estimate, info.decimals)} ${info.symbol} for 25 dollars` : '')
const now = (await publicClient.getBlock()).timestamp
const { id } = await sdk.createRound(ctx(owner), {
  token,
  ticketSize: TICKET,
  minTokensPerTicket: (((estimate ?? 5n) / 5n) * 90n) / 100n,
  minTickets: 2,
  maxTickets: 50,
  commitEnd: now + SALE,
  executeEnd: now + SALE + 3600n,
  maxPerWallet: 3,
})
const round = await sdk.readRound(publicClient, SHOAL, id)
check('The round is paid in the test dollar and limits each wallet to 3 tickets', round.quote?.toLowerCase() === dollar.toLowerCase() && round.maxPerWallet === 3, `round ${id}`)

// Two wallets take tickets. The second is new; it gets a little coin for fees and mints its own dollars.
await mined(await owner.sendTransaction({ to: second.account.address, value: parseEther('0.0006') }))
await mined(await owner.writeContract({ address: dollar, abi: dollarAbi, functionName: 'mint', args: [TICKET * 10n] }))
await mined(await second.writeContract({ address: dollar, abi: dollarAbi, functionName: 'mint', args: [TICKET * 10n] }))
const vaultOf = async (w: typeof owner) => sdk.vaultFromSignature(await w.signMessage({ message: sdk.vaultMessage(chainId, SHOAL) }), chainId, SHOAL)
const vaults = [await vaultOf(owner), await vaultOf(second)]
const take = async (w: typeof owner, v: (typeof vaults)[number], n: number) =>
  sdk.buyTickets(ctx(w), id, sdk.nextCommitments(v, id, await sdk.readTickets(publicClient, SHOAL, id), n), TICKET, dollar)
await take(owner, vaults[0]!, 3)
await take(second, vaults[1]!, 2)
check('Five tickets are paid in test dollars', (await publicClient.readContract({ address: dollar, abi: erc20Abi, functionName: 'balanceOf', args: [SHOAL] })) >= TICKET * 5n)
const fourth = await take(owner, vaults[0]!, 1).then(
  () => 'accepted',
  (e: Error) => e.message,
)
check('A fourth ticket for the same wallet is refused', /WalletLimit/.test(fourth))

// --- the buy
for (;;) {
  if ((await publicClient.getBlock()).timestamp >= round.commitEnd) break
  await new Promise((r) => setTimeout(r, 3000))
  // A local copy only makes a block when asked; a real network ignores this.
  await publicClient.request({ method: 'evm_mine' as never, params: [] as never }).catch(() => {})
}
const buy = await sdk.execute(ctx(owner), id)
const after = await sdk.readRound(publicClient, SHOAL, id)
check(
  'The round buys on OpenFour with the dollars',
  after.bought && after.tokensPerTicket >= round.minTokensPerTicket,
  `${formatUnits(after.tokensPerTicket, info.decimals)} ${info.symbol} a ticket`,
)
check('Nothing is left allowed to OpenFour', (await publicClient.readContract({ address: dollar, abi: erc20Abi, functionName: 'allowance', args: [SHOAL, core] })) === 0n)

// --- a private claim to a new address
const to = privateKeyToAccount(generatePrivateKey()).address
const tickets = await sdk.readTickets(publicClient, SHOAL, id)
const mine = sdk.findTickets(vaults[1]!, id, tickets)
const proof = await sdk.proveSpend(
  mine[0]!.identity,
  tickets,
  { chainId, shoal: SHOAL, round: id, action: sdk.ACTION_CLAIM, to, relayer: '0x0000000000000000000000000000000000000000', fee: 0n },
  ARTIFACTS,
)
await sdk.claim(ctx(owner), { id, proof, to, relayer: '0x0000000000000000000000000000000000000000', fee: 0n })
const [gotToken, gotDollar] = await Promise.all([token, dollar].map((a) => publicClient.readContract({ address: a, abi: erc20Abi, functionName: 'balanceOf', args: [to] })))
check('A ticket pays its tokens to a new address', gotToken === after.tokensPerTicket)
check('What the buy left comes with it, in test dollars', gotDollar === after.backPerTicket, `${formatUnits(after.backPerTicket, 18)} dollars`)

const { checks } = await sdk.auditRound(publicClient, SHOAL, id)
for (const c of checks) check(`Audit: ${c.name}`, c.ok, c.detail)

const out = { chainId, registry: REGISTRY, shoal: SHOAL, dollar, token, round: id.toString(), buy }
if (process.env.OUT) fs.writeFileSync(process.env.OUT, `${JSON.stringify(out, null, 2)}\n`)
console.log(JSON.stringify(out, null, 2))
console.log(`spent ${formatEther(start - (await publicClient.getBalance({ address: me })))}`)
console.log(failed === 0 ? 'all checks passed' : `${failed} check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
