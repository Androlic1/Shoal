// What a round costs, measured: the gas of every step of a real round on the
// test network, priced at BNB Chain mainnet's gas price and Chainlink's
// BNB/USD read at the moment of the run, and the time one proof takes here.
// It reads only and needs no key.
//   RPC=https://bsc-testnet-rpc.publicnode.com ROUND=5 npx tsx scripts/costs.ts
//   [OUT=docs/costs.json] writes what it found
import fs from 'node:fs'
import { createPublicClient, http, parseAbiItem, formatUnits, type Address, type Hash } from 'viem'
import * as sdk from '../sdk/src/index.js'

const RPC = process.env.RPC ?? 'https://bsc-testnet-rpc.publicnode.com'
const MAINNET = process.env.MAINNET_RPC ?? 'https://bsc-rpc.publicnode.com'
const SHOAL = (process.env.SHOAL ?? JSON.parse(fs.readFileSync(new URL('../web/src/deployments/bscTestnet.json', import.meta.url), 'utf8')).shoal) as Address
const ROUND = BigInt(process.env.ROUND ?? 5)
/// Chainlink's BNB / USD feed on BNB Chain mainnet.
const FEED = '0x0567F2323251f0Aab15c8dFb1967E4e8A7D42aeE' as const
const ARTIFACTS = { base: new URL('../web/public/artifacts', import.meta.url).pathname }

const client = createPublicClient({ transport: http(RPC) })
const mainnet = createPublicClient({ transport: http(MAINNET) })

const created = parseAbiItem([
  'event RoundCreated(uint256 indexed id, address indexed token, address indexed creator, address quote, Terms terms)',
  'struct Terms { address token; uint256 ticketSize; uint256 minTokensPerTicket; uint32 minTickets; uint32 maxTickets; uint64 commitEnd; uint64 executeEnd; uint32 maxPerWallet; uint32 minWallets; address runner; uint32 claimDelay; uint8 parts; uint32 partInterval; }',
])
const ticket = parseAbiItem('event Ticket(uint256 indexed id, uint256 indexed index, uint256 commitment, address indexed buyer)')
const bought = parseAbiItem('event Bought(uint256 indexed id, uint256 tickets, uint256 spent, uint256 tokensBought, uint256 tokensPerTicket, uint256 backPerTicket)')
const claimed = parseAbiItem(
  'event Claimed(uint256 indexed id, uint8 part, uint256 nullifier, address indexed to, address indexed relayer, uint256 tokens, uint256 feeTokens, uint256 back, uint256 gift)',
)
type Found = { transactionHash: Hash; blockNumber: bigint }

/// Every log of one event of the round, read backwards in spans the public node allows.
async function logsOf(event: typeof created | typeof ticket | typeof bought | typeof claimed, upTo: bigint, enough: (found: number) => boolean): Promise<Found[]> {
  const out: Found[] = []
  const SPAN = 5000n
  for (let to = upTo; to > 0n && upTo - to < 400_000n; to -= SPAN) {
    const from = to > SPAN ? to - SPAN + 1n : 0n
    const logs = await client.getLogs({ address: SHOAL, event: event as typeof ticket, args: { id: ROUND }, fromBlock: from, toBlock: to })
    out.push(...logs.map((l) => ({ transactionHash: l.transactionHash, blockNumber: l.blockNumber })))
    if (enough(out.length)) break
  }
  return out
}

const round = await sdk.readRound(client, SHOAL, ROUND)
const tip = await client.getBlockNumber()
const claims = await logsOf(claimed, tip, (n) => n >= Number(round.spent))
const buysOnOpenFour = await logsOf(bought, tip, (n) => n >= 1)
const boughtAt = buysOnOpenFour[0]?.blockNumber ?? tip
const tickets = await logsOf(ticket, boughtAt, (n) => n >= Number(round.tickets))
const firstTicket = tickets.reduce((a, l) => (l.blockNumber < a ? l.blockNumber : a), boughtAt)
const openings = await logsOf(created, firstTicket, (n) => n >= 1)

const gasOf = async (hash: Hash) => (await client.getTransactionReceipt({ hash })).gasUsed
const unique = (logs: Found[]) => [...new Set(logs.map((l) => l.transactionHash))]
const sorted = (xs: bigint[]) => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
/// The middle value, or the mean of the two middle ones.
const median = (xs: bigint[]) => {
  const s = sorted(xs)
  const mid = s.length >> 1
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2n
}

// A purchase is one transaction with one to three tickets in it.
const perBuy = new Map<Hash, number>()
for (const l of tickets) perBuy.set(l.transactionHash, (perBuy.get(l.transactionHash) ?? 0) + 1)
const buys: Record<number, bigint[]> = {}
for (const [hash, n] of perBuy) (buys[n] ??= []).push(await gasOf(hash))

const steps: { step: string; who: string; gas: bigint; sample: number; least?: bigint; most?: bigint }[] = []
const spread = (xs: bigint[]) => ({ gas: median(xs), sample: xs.length, least: sorted(xs)[0]!, most: sorted(xs).at(-1)! })
if (openings[0]) steps.push({ step: 'Open a round', who: 'whoever starts it', gas: await gasOf(openings[0].transactionHash), sample: 1 })
for (const n of Object.keys(buys).map(Number).sort()) steps.push({ step: `Take ${n} ticket${n === 1 ? '' : 's'}`, who: 'each wallet', ...spread(buys[n]!) })
if (buysOnOpenFour[0]) steps.push({ step: `Buy on OpenFour for all ${round.tickets} tickets`, who: 'anyone, once', gas: await gasOf(buysOnOpenFour[0].transactionHash), sample: 1 })
const claimGas = await Promise.all(unique(claims).map(gasOf))
if (claimGas.length) steps.push({ step: 'Claim one ticket to a new address', who: 'a relayer, repaid from the claim', ...spread(claimGas) })

const gasPrice = await mainnet.getGasPrice()
const [, answer] = await mainnet.readContract({
  address: FEED,
  abi: [parseAbiItem('function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)')],
  functionName: 'latestRoundData',
})
const bnbUsd = Number(answer) / 1e8
const usd = (gas: bigint) => Number(formatUnits(gas * gasPrice, 18)) * bnbUsd

// One proof, timed here: a claim of a ticket made for this test, in a tree of this round's tickets and that one.
const all = await sdk.readTickets(client, SHOAL, ROUND)
const identity = sdk.ticketIdentity(sdk.randomVault(97, SHOAL), ROUND, 0)
const group = [...all, identity.commitment]
const started = performance.now()
await sdk.proveSpend(identity, group, { chainId: 97, shoal: SHOAL, round: ROUND, action: sdk.ACTION_CLAIM, to: SHOAL }, ARTIFACTS)
const proofSeconds = (performance.now() - started) / 1000

console.log(`Round ${ROUND} of ${SHOAL}: ${round.tickets} tickets, ${round.spent} paid out`)
console.log(`Mainnet gas price ${formatUnits(gasPrice, 9)} gwei, BNB at $${bnbUsd.toFixed(2)} (Chainlink)\n`)
for (const s of steps)
  console.log(`${s.step.padEnd(40)} ${s.gas.toString().padStart(9)} gas  $${usd(s.gas).toFixed(4)}  ${s.who}${s.sample > 1 ? `  (median of ${s.sample})` : ''}`)
console.log(`\nOne proof in a tree of ${group.length} leaves: ${proofSeconds.toFixed(1)} s on this machine`)

if (process.env.OUT)
  fs.writeFileSync(
    process.env.OUT,
    `${JSON.stringify(
      {
        round: ROUND.toString(),
        shoal: SHOAL,
        readAt: new Date().toISOString(),
        mainnetGasPriceGwei: formatUnits(gasPrice, 9),
        bnbUsd,
        steps: steps.map((s) => ({
          ...s,
          gas: s.gas.toString(),
          least: s.least?.toString(),
          most: s.most?.toString(),
          usd: Number(usd(s.gas).toFixed(5)),
        })),
        proof: { tickets: group.length, seconds: Number(proofSeconds.toFixed(1)) },
      },
      null,
      2,
    )}\n`,
  )
process.exit(0)
