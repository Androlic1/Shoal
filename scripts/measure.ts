/*
 * measure.ts — how much buying happens at the very start of Four.meme launches?
 *
 * What it measures
 *   Four.meme's bonding-curve launchpad on BNB Chain runs through one contract,
 *   TokenManager2 (0x5c952063c7fc8610FFDB798152D69F0B9550762b). It emits
 *     TokenCreate(address creator, address token, uint256 requestId, string name,
 *                 string symbol, uint256 totalSupply, uint256 launchTime, uint256 launchFee)
 *     TokenPurchase(address token, address account, uint256 price, uint256 amount,
 *                   uint256 cost, uint256 fee, uint256 offers, uint256 funds)
 *   This script reads every such event in a continuous recent window and, for
 *   each token created in the window, works out how early the first buys came:
 *   in the creation transaction, in the creation block, within 3 / 10 blocks,
 *   how many distinct buyer addresses appeared in the first 10 blocks, and what
 *   share of the token's first-hour purchase cost was spent in those blocks.
 *
 * Definitions
 *   c                 = block of the token's TokenCreate event
 *   "within N blocks" = a TokenPurchase for that token in a block <= c + N
 *   "creator"         = the `creator` field of TokenCreate
 *   "buyer"           = the `account` field of TokenPurchase (the address the
 *                       contract credits; a router/bot contract shows up as itself)
 *   "first hour"      = purchases with block timestamp < creation timestamp + 3600 s.
 *                       Timestamps come from block headers sampled every 2000 blocks
 *                       and linearly interpolated in between.
 *   The 60 s / 300 s / first-hour figures use the same interpolated timestamps;
 *   launches near the window end are only observed up to the window end.
 *   Launches created in the last 10 blocks of the window are dropped (their first
 *   10 blocks are not fully visible). Cost-share figures only use launches created
 *   at least one hour before the window end and with a non-zero first-hour cost.
 *   `cost` is in the token's quote asset (BNB or a BEP20); shares are per token,
 *   so units never mix.
 *
 *   Many launches never attract anyone but their creator, so the same figures are
 *   also printed for the subset that drew at least one non-creator buy in its
 *   first hour (or before the window ended).
 *
 * What it does not see
 *   Launches or buys through other contracts (TokenManager V1, OpenFour, other
 *   launchpads); who is really behind an address; anything outside the window.
 *
 * How to run (read-only JSON-RPC, no keys, no transactions)
 *   cd /home/user/shoal && npx tsx scripts/measure.ts
 *   Environment:
 *     RPC        JSON-RPC endpoint          (default https://bsc.api.pocket.network)
 *     HOURS      window length in hours     (default 24)
 *     END_BLOCK  last block of the window   (default: latest - 20; set it to reproduce a run)
 *     CHUNK      blocks per eth_getLogs     (default 500; halved automatically on errors)
 *     MAX_RPS    request rate cap           (default 0.95, i.e. under 60 requests a minute)
 *     OUT        file to write the JSON summary to (optional)
 *     ROWS       file to write the per-launch rows to (optional)
 *     SAMPLE     number of random launches to print in detail for hand checks (default 3)
 *   The endpoint must serve eth_getLogs for the whole window. Many free endpoints
 *   only serve logs for the last hour or so (bsc-rpc.publicnode.com: roughly the
 *   last 8,000 blocks) or cap ranges below 500 blocks; lower HOURS or CHUNK for those.
 */
import { writeFileSync } from 'node:fs'
import { createPublicClient, http, parseAbi, decodeEventLog, keccak256, toBytes, type Hex } from 'viem'
import { bsc } from 'viem/chains'

const RPC = process.env.RPC ?? 'https://bsc.api.pocket.network'
const HOURS = Number(process.env.HOURS ?? 24)
const CHUNK = Number(process.env.CHUNK ?? 500)
const SAMPLE = Number(process.env.SAMPLE ?? 3)
const CONCURRENCY = 4
const TS_GRID = 2000
const MAX_RPS = Number(process.env.MAX_RPS ?? 0.95)
const MANAGER = '0x5c952063c7fc8610FFDB798152D69F0B9550762b' as const

const SIG_CREATE = 'TokenCreate(address,address,uint256,string,string,uint256,uint256,uint256)'
const SIG_BUY = 'TokenPurchase(address,address,uint256,uint256,uint256,uint256,uint256,uint256)'
const TOPIC_CREATE = keccak256(toBytes(SIG_CREATE))
const TOPIC_BUY = keccak256(toBytes(SIG_BUY))
const abi = parseAbi([
  'event TokenCreate(address creator, address token, uint256 requestId, string name, string symbol, uint256 totalSupply, uint256 launchTime, uint256 launchFee)',
  'event TokenPurchase(address token, address account, uint256 price, uint256 amount, uint256 cost, uint256 fee, uint256 offers, uint256 funds)',
])

const client = createPublicClient({ chain: bsc, transport: http(RPC, { timeout: 60_000, retryCount: 0 }) })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Global throttle: every request waits for its slot so the rate cap is never exceeded.
let nextSlot = 0
async function slot() {
  const now = Date.now()
  const at = Math.max(now, nextSlot)
  nextSlot = at + 1000 / MAX_RPS
  if (at > now) await sleep(at - now)
}

async function retry<T>(fn: () => Promise<T>, tries = 6): Promise<T> {
  let last: unknown
  for (let i = 0; i < tries; i++) {
    try {
      await slot()
      return await fn()
    } catch (e) {
      last = e
      await sleep(1000 * 2 ** i)
    }
  }
  throw last
}

async function pool<I, O>(items: I[], n: number, fn: (x: I) => Promise<O>): Promise<O[]> {
  const out: O[] = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++
        out[i] = await fn(items[i] as I)
      }
    }),
  )
  return out
}

const tsCache = new Map<number, number>()
async function blockTs(n: number): Promise<number> {
  const hit = tsCache.get(n)
  if (hit !== undefined) return hit
  const b = await retry(() => client.getBlock({ blockNumber: BigInt(n) }))
  const t = Number(b.timestamp)
  tsCache.set(n, t)
  return t
}

type RawLog = { topics: Hex[]; data: Hex; blockNumber: bigint; transactionHash: Hex; logIndex: number }

// Fetch logs for [from, to]; on failure split the range in half and try again.
async function getLogs(from: number, to: number): Promise<RawLog[]> {
  try {
    return (await retry(
      () =>
        client.request({
          method: 'eth_getLogs',
          params: [
            {
              address: MANAGER,
              topics: [[TOPIC_CREATE, TOPIC_BUY]],
              fromBlock: `0x${from.toString(16)}`,
              toBlock: `0x${to.toString(16)}`,
            },
          ],
        }),
      6,
    ).then((ls) =>
      (ls as any[]).map((l) => ({
        topics: l.topics,
        data: l.data,
        blockNumber: BigInt(l.blockNumber),
        transactionHash: l.transactionHash,
        logIndex: Number(l.logIndex),
      })),
    )) as RawLog[]
  } catch (e) {
    // Only split when the endpoint objects to the range itself, not on rate limits or outages.
    if (to === from || !/range|limit exceeded|too large|too many results/i.test(String((e as any)?.details ?? (e as any)?.message ?? ''))) throw e
    const mid = Math.floor((from + to) / 2)
    return [...(await getLogs(from, mid)), ...(await getLogs(mid + 1, to))]
  }
}

function quantile(sorted: number[], q: number): number | null {
  if (sorted.length === 0) return null
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo)
}
const pct = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 10000) / 100)
const round = (x: number | null, p = 4) => (x === null ? null : Math.round(x * 10 ** p) / 10 ** p)

async function main() {
  // ---- window ----
  const latest = Number(await retry(() => client.getBlockNumber()))
  const end = process.env.END_BLOCK ? Number(process.env.END_BLOCK) : latest - 20
  const endTs = await blockTs(end)
  const targetTs = endTs - Math.round(HOURS * 3600)
  // Binary search for the first block whose timestamp is >= targetTs.
  let lo = Math.max(1, end - Math.ceil(HOURS * 3600 * 5)) // assumes blocks are never faster than 5 per second
  let hi = end
  if ((await blockTs(lo)) > targetTs) throw new Error('window start is outside the search bound')
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if ((await blockTs(mid)) < targetTs) lo = mid + 1
    else hi = mid
  }
  const start = lo
  const startTs = await blockTs(start)
  console.error(`window: blocks ${start}..${end} (${end - start + 1} blocks)`)

  // ---- timestamps on a grid, for interpolation ----
  const grid: number[] = []
  for (let b = start; b < end; b += TS_GRID) grid.push(b)
  grid.push(end)
  const gridTs = await pool(grid, CONCURRENCY, blockTs)
  const tsOf = (block: number): number => {
    let i = Math.min(grid.length - 2, Math.max(0, Math.floor((block - start) / TS_GRID)))
    const b0 = grid[i]!
    const b1 = grid[i + 1]!
    return gridTs[i]! + ((gridTs[i + 1]! - gridTs[i]!) * (block - b0)) / (b1 - b0)
  }

  // ---- logs ----
  const ranges: [number, number][] = []
  for (let b = start; b <= end; b += CHUNK) ranges.push([b, Math.min(end, b + CHUNK - 1)])
  let done = 0
  const chunks = await pool(ranges, CONCURRENCY, async ([a, b]) => {
    const r = await getLogs(a, b)
    if (++done % 20 === 0) console.error(`  logs ${done}/${ranges.length}`)
    return r
  })
  const logs = chunks.flat()

  type Launch = { token: string; creator: string; block: number; tx: Hex; logIndex: number }
  type Buy = { account: string; cost: bigint; block: number; tx: Hex; logIndex: number }
  const launches: Launch[] = []
  const buys = new Map<string, Buy[]>()
  let undecodable = 0
  let nBuys = 0
  for (const l of logs) {
    try {
      const d = decodeEventLog({ abi, topics: l.topics as [Hex, ...Hex[]], data: l.data })
      const block = Number(l.blockNumber)
      if (d.eventName === 'TokenCreate') {
        launches.push({
          token: d.args.token.toLowerCase(),
          creator: d.args.creator.toLowerCase(),
          block,
          tx: l.transactionHash,
          logIndex: l.logIndex,
        })
      } else {
        const t = d.args.token.toLowerCase()
        if (!buys.has(t)) buys.set(t, [])
        buys.get(t)!.push({ account: d.args.account.toLowerCase(), cost: d.args.cost, block, tx: l.transactionHash, logIndex: l.logIndex })
        nBuys++
      }
    } catch {
      undecodable++
    }
  }

  // ---- per-launch metrics ----
  const cohort = launches.filter((l) => l.block <= end - 10)
  const rows = cohort.map((l) => {
    const bs = (buys.get(l.token) ?? []).filter((b) => b.block > l.block || (b.block === l.block && b.logIndex > l.logIndex))
    const nonCreator = (b: Buy) => b.account !== l.creator
    const inTx = bs.filter((b) => b.tx === l.tx)
    const inBlock = bs.filter((b) => b.block === l.block)
    const in3 = bs.filter((b) => b.block <= l.block + 3)
    const in10 = bs.filter((b) => b.block <= l.block + 10)
    const hourEndTs = tsOf(l.block) + 3600
    const fullHour = hourEndTs <= endTs
    const inHour = bs.filter((b) => tsOf(b.block) < hourEndTs)
    const in60s = bs.filter((b) => tsOf(b.block) < tsOf(l.block) + 60)
    const in300s = bs.filter((b) => tsOf(b.block) < tsOf(l.block) + 300)
    const firstOther = bs.find(nonCreator) // logs arrive in chain order
    const sum = (xs: Buy[]) => xs.reduce((a, b) => a + b.cost, 0n)
    const hourCost = sum(inHour)
    const share = (xs: Buy[]) => (hourCost === 0n ? null : Number((sum(xs) * 1_000_000n) / hourCost) / 1_000_000)
    return {
      token: l.token,
      creator: l.creator,
      createBlock: l.block,
      createTx: l.tx,
      buyInCreateTx: inTx.length > 0,
      creatorBuyInCreateTx: inTx.some((b) => !nonCreator(b)),
      nonCreatorBuyInCreateTx: inTx.some(nonCreator),
      nonCreatorBuyInCreateBlock: inBlock.some(nonCreator),
      nonCreatorBuyInCreateBlockOtherTx: inBlock.some((b) => nonCreator(b) && b.tx !== l.tx),
      anyBuyInCreateBlock: inBlock.length > 0,
      nonCreatorBuyWithin3: in3.some(nonCreator),
      nonCreatorBuyWithin10: in10.some(nonCreator),
      anyBuyWithin10: in10.length > 0,
      nonCreatorBuyWithin60s: in60s.some(nonCreator),
      nonCreatorBuyWithin300s: in300s.some(nonCreator),
      nonCreatorBuyInFirstHour: inHour.some(nonCreator),
      blocksToFirstNonCreatorBuy: firstOther && tsOf(firstOther.block) < hourEndTs ? firstOther.block - l.block : null,
      buyersWithin10: new Set(in10.map((b) => b.account)).size,
      nonCreatorBuyersWithin10: new Set(in10.filter(nonCreator).map((b) => b.account)).size,
      buysWithin10: in10.length,
      buysInFirstHour: inHour.length,
      fullHourObserved: fullHour,
      firstHourCost: hourCost.toString(),
      shareCreateBlock: share(inBlock),
      shareWithin10: share(in10),
    }
  })

  const n = rows.length
  const count = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).length
  const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b)
  const buyers10 = sorted(rows.map((r) => r.buyersWithin10))
  const ncBuyers10 = sorted(rows.map((r) => r.nonCreatorBuyersWithin10))
  const shareRows = rows.filter((r) => r.fullHourObserved && r.shareWithin10 !== null)
  const share10 = sorted(shareRows.map((r) => r.shareWithin10!))
  const share0 = sorted(shareRows.map((r) => r.shareCreateBlock!))
  const blockTime = (endTs - startTs) / (end - start)

  // Same questions, restricted to launches that drew at least one buy from someone
  // other than the creator during their first hour (or before the window ended).
  const drew = rows.filter((r) => r.nonCreatorBuyInFirstHour)
  const gaps = sorted(drew.map((r) => r.blocksToFirstNonCreatorBuy!))
  const drewBuyers10 = sorted(drew.map((r) => r.buyersWithin10))
  const drewShare = drew.filter((r) => r.fullHourObserved && r.shareWithin10 !== null)
  const drewShare10 = sorted(drewShare.map((r) => r.shareWithin10!))
  const drewShare0 = sorted(drewShare.map((r) => r.shareCreateBlock!))
  const dc = (f: (r: (typeof rows)[number]) => boolean) => pct(drew.filter(f).length, drew.length)
  const launchesWithOutsideBuyer = {
    note: 'subset: launches with at least one non-creator buy in their first hour (or before window end)',
    launches: drew.length,
    pctOfAllLaunches: pct(drew.length, n),
    pctBuyInCreationTx: dc((r) => r.buyInCreateTx),
    pctNonCreatorBuyInCreationBlock: dc((r) => r.nonCreatorBuyInCreateBlock),
    pctNonCreatorBuyWithin3Blocks: dc((r) => r.nonCreatorBuyWithin3),
    pctNonCreatorBuyWithin10Blocks: dc((r) => r.nonCreatorBuyWithin10),
    pctNonCreatorBuyWithin60Seconds: dc((r) => r.nonCreatorBuyWithin60s),
    pctNonCreatorBuyWithin300Seconds: dc((r) => r.nonCreatorBuyWithin300s),
    blocksToFirstNonCreatorBuy: { median: quantile(gaps, 0.5), p25: quantile(gaps, 0.25), p75: quantile(gaps, 0.75), p90: round(quantile(gaps, 0.9), 1) },
    secondsToFirstNonCreatorBuyMedian: round((quantile(gaps, 0.5) ?? NaN) * blockTime, 1),
    distinctBuyersFirst10Blocks: { median: quantile(drewBuyers10, 0.5), p90: quantile(drewBuyers10, 0.9) },
    firstHourCostShare: {
      launchesUsed: drewShare.length,
      medianShareInCreationBlock: round(quantile(drewShare0, 0.5)),
      medianShareInFirst10Blocks: round(quantile(drewShare10, 0.5)),
    },
  }

  const summary = {
    rpc: RPC,
    contract: MANAGER,
    events: { [SIG_CREATE]: TOPIC_CREATE, [SIG_BUY]: TOPIC_BUY },
    window: {
      hoursRequested: HOURS,
      startBlock: start,
      endBlock: end,
      blocks: end - start + 1,
      startTimestamp: startTs,
      endTimestamp: endTs,
      startUtc: new Date(startTs * 1000).toISOString(),
      endUtc: new Date(endTs * 1000).toISOString(),
      seconds: endTs - startTs,
      avgBlockTimeSeconds: round(blockTime),
      tenBlocksInSeconds: round(blockTime * 10, 2),
    },
    raw: {
      tokenCreateEvents: launches.length,
      tokenPurchaseEvents: nBuys,
      undecodableLogs: undecodable,
      launchesDroppedCreatedInLast10Blocks: launches.length - n,
    },
    launchesCounted: n,
    pct: {
      buyInCreationTx: pct(
        count((r) => r.buyInCreateTx),
        n,
      ),
      creatorBuyInCreationTx: pct(
        count((r) => r.creatorBuyInCreateTx),
        n,
      ),
      nonCreatorBuyInCreationTx: pct(
        count((r) => r.nonCreatorBuyInCreateTx),
        n,
      ),
      anyBuyInCreationBlock: pct(
        count((r) => r.anyBuyInCreateBlock),
        n,
      ),
      nonCreatorBuyInCreationBlock: pct(
        count((r) => r.nonCreatorBuyInCreateBlock),
        n,
      ),
      nonCreatorBuyInCreationBlockSeparateTx: pct(
        count((r) => r.nonCreatorBuyInCreateBlockOtherTx),
        n,
      ),
      nonCreatorBuyWithin3Blocks: pct(
        count((r) => r.nonCreatorBuyWithin3),
        n,
      ),
      nonCreatorBuyWithin10Blocks: pct(
        count((r) => r.nonCreatorBuyWithin10),
        n,
      ),
      anyBuyWithin10Blocks: pct(
        count((r) => r.anyBuyWithin10),
        n,
      ),
      nonCreatorBuyWithin60Seconds: pct(
        count((r) => r.nonCreatorBuyWithin60s),
        n,
      ),
      nonCreatorBuyWithin300Seconds: pct(
        count((r) => r.nonCreatorBuyWithin300s),
        n,
      ),
      nonCreatorBuyInFirstHourOrToWindowEnd: pct(
        count((r) => r.nonCreatorBuyInFirstHour),
        n,
      ),
    },
    counts: {
      buyInCreationTx: count((r) => r.buyInCreateTx),
      creatorBuyInCreationTx: count((r) => r.creatorBuyInCreateTx),
      nonCreatorBuyInCreationTx: count((r) => r.nonCreatorBuyInCreateTx),
      anyBuyInCreationBlock: count((r) => r.anyBuyInCreateBlock),
      nonCreatorBuyInCreationBlock: count((r) => r.nonCreatorBuyInCreateBlock),
      nonCreatorBuyInCreationBlockSeparateTx: count((r) => r.nonCreatorBuyInCreateBlockOtherTx),
      nonCreatorBuyWithin3Blocks: count((r) => r.nonCreatorBuyWithin3),
      nonCreatorBuyWithin10Blocks: count((r) => r.nonCreatorBuyWithin10),
      anyBuyWithin10Blocks: count((r) => r.anyBuyWithin10),
      nonCreatorBuyWithin60Seconds: count((r) => r.nonCreatorBuyWithin60s),
      nonCreatorBuyWithin300Seconds: count((r) => r.nonCreatorBuyWithin300s),
      nonCreatorBuyInFirstHourOrToWindowEnd: count((r) => r.nonCreatorBuyInFirstHour),
    },
    distinctBuyersFirst10Blocks: {
      median: quantile(buyers10, 0.5),
      p90: quantile(buyers10, 0.9),
      max: buyers10[buyers10.length - 1] ?? null,
      medianExcludingCreator: quantile(ncBuyers10, 0.5),
      p90ExcludingCreator: quantile(ncBuyers10, 0.9),
    },
    firstHourCostShare: {
      launchesUsed: shareRows.length,
      note: 'launches created >= 1 hour before window end with non-zero first-hour purchase cost',
      medianShareInCreationBlock: round(quantile(share0, 0.5)),
      medianShareInFirst10Blocks: round(quantile(share10, 0.5)),
      p25ShareInFirst10Blocks: round(quantile(share10, 0.25)),
      p75ShareInFirst10Blocks: round(quantile(share10, 0.75)),
      launchesWithAllFirstHourCostInFirst10Blocks: shareRows.filter((r) => r.shareWithin10 === 1).length,
    },
    launchesWithOutsideBuyer,
    sample: [...rows].sort(() => Math.random() - 0.5).slice(0, SAMPLE),
  }

  console.log(JSON.stringify(summary, null, 2))
  if (process.env.ROWS) writeFileSync(process.env.ROWS, JSON.stringify(rows))
  if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(summary, null, 2))

  const p = summary.pct
  const line = (k: string, v: unknown) => console.log(`${k.padEnd(58)} ${v}`)
  console.log('\nFour.meme TokenManager2 — buying at the start of launches')
  line('window (blocks)', `${start}..${end}`)
  line('window (UTC)', `${summary.window.startUtc} .. ${summary.window.endUtc}`)
  line('average block time (s) / 10 blocks (s)', `${summary.window.avgBlockTimeSeconds} / ${summary.window.tenBlocksInSeconds}`)
  line('launches counted', n)
  line('% with a buy in the creation transaction', p.buyInCreationTx)
  line('% where the creator buys in the creation transaction', p.creatorBuyInCreationTx)
  line('% with a non-creator buy in the creation block', p.nonCreatorBuyInCreationBlock)
  line('  ... of which in a separate transaction', p.nonCreatorBuyInCreationBlockSeparateTx)
  line('% with a non-creator buy within 3 blocks', p.nonCreatorBuyWithin3Blocks)
  line('% with a non-creator buy within 10 blocks', p.nonCreatorBuyWithin10Blocks)
  line('% with a non-creator buy within 60 s / 300 s', `${p.nonCreatorBuyWithin60Seconds} / ${p.nonCreatorBuyWithin300Seconds}`)
  line('% with a non-creator buy in first hour (or to window end)', p.nonCreatorBuyInFirstHourOrToWindowEnd)
  line('distinct buyers in first 10 blocks: median / p90', `${summary.distinctBuyersFirst10Blocks.median} / ${summary.distinctBuyersFirst10Blocks.p90}`)
  line('median share of first-hour cost in creation block', summary.firstHourCostShare.medianShareInCreationBlock)
  line('median share of first-hour cost in first 10 blocks', summary.firstHourCostShare.medianShareInFirst10Blocks)
  line('  (launches used for the share figures)', summary.firstHourCostShare.launchesUsed)
  const w = launchesWithOutsideBuyer
  console.log('\nSubset: launches with a non-creator buy in their first hour')
  line('launches (and % of all)', `${w.launches} (${w.pctOfAllLaunches}%)`)
  line('% with a non-creator buy in the creation block', w.pctNonCreatorBuyInCreationBlock)
  line('% with a non-creator buy within 3 / 10 blocks', `${w.pctNonCreatorBuyWithin3Blocks} / ${w.pctNonCreatorBuyWithin10Blocks}`)
  line('% with a non-creator buy within 60 s / 300 s', `${w.pctNonCreatorBuyWithin60Seconds} / ${w.pctNonCreatorBuyWithin300Seconds}`)
  line('blocks to first non-creator buy: median / p90', `${w.blocksToFirstNonCreatorBuy.median} / ${w.blocksToFirstNonCreatorBuy.p90}`)
  line('median share of first-hour cost in first 10 blocks', w.firstHourCostShare.medianShareInFirst10Blocks)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
