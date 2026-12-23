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
 *   Who the early buyers are ("early" = within 10 blocks of creation, "outside"
 *   = account is not the creator):
 *     - concentration: how many distinct addresses made early outside buys, what
 *       share of those buys the busiest 1 / 5 / 10 / 20 addresses made, how many
 *       addresses did so in 2+ / 5+ / 20+ different launches, and whether each of
 *       the ten busiest addresses has contract code (eth_getCode at latest block);
 *     - follow-on: how many further distinct addresses (neither the creator nor
 *       the first outside buyer) bought in the 60 s / 10 blocks after a launch's
 *       first outside buy;
 *     - identifiability: for a seeded random sample of outside purchases made in
 *       the first 60 s of launches, whether `account` equals the sender of the
 *       transaction (eth_getTransactionByHash) and whether the transaction was
 *       sent straight to TokenManager2 or through another contract.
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
 *     BUYER_SAMPLE  purchases to fetch transactions for in the identifiability check (default 300)
 *     SEED       seed for all random sampling (default: END_BLOCK, so a fixed window gives a fixed sample)
 *     LOGS_CACHE file to keep the raw logs of a window in, so a rerun of the same window skips the log download (optional)
 *     SAMPLE     number of random launches to print in detail for hand checks (default 3)
 *   The endpoint must serve eth_getLogs for the whole window. Many free endpoints
 *   only serve logs for the last hour or so (bsc-rpc.publicnode.com: roughly the
 *   last 8,000 blocks) or cap ranges below 500 blocks; lower HOURS or CHUNK for those.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createPublicClient, http, parseAbi, decodeEventLog, keccak256, toBytes, type Hex } from 'viem'
import { bsc } from 'viem/chains'

const RPC = process.env.RPC ?? 'https://bsc.api.pocket.network'
const HOURS = Number(process.env.HOURS ?? 24)
const CHUNK = Number(process.env.CHUNK ?? 500)
const SAMPLE = Number(process.env.SAMPLE ?? 3)
const BUYER_SAMPLE = Number(process.env.BUYER_SAMPLE ?? 300)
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

// Small seeded generator (mulberry32) so samples can be reproduced.
function seeded(seed: number) {
  let a = seed | 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
function pick<T>(xs: T[], k: number, rand: () => number): T[] {
  const a = [...xs]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    const t = a[i]!
    a[i] = a[j]!
    a[j] = t
  }
  return a.slice(0, k)
}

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
  const cacheFile = process.env.LOGS_CACHE
  let logs: RawLog[] | null = null
  if (cacheFile && existsSync(cacheFile)) {
    const c = JSON.parse(readFileSync(cacheFile, 'utf8'))
    if (c.contract === MANAGER && c.start === start && c.end === end) {
      logs = (c.logs as any[]).map((l) => ({ ...l, blockNumber: BigInt(l.blockNumber) }))
      console.error(`  logs: ${logs.length} read from cache`)
    }
  }
  if (!logs) {
    let done = 0
    const chunks = await pool(ranges, CONCURRENCY, async ([a, b]) => {
      const r = await getLogs(a, b)
      if (++done % 20 === 0) console.error(`  logs ${done}/${ranges.length}`)
      return r
    })
    logs = chunks.flat()
    if (cacheFile) writeFileSync(cacheFile, JSON.stringify({ contract: MANAGER, start, end, logs: logs.map((l) => ({ ...l, blockNumber: Number(l.blockNumber) })) }))
  }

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

  // ---- who the early buyers are ----
  const rand = seeded(Number(process.env.SEED ?? end))
  const after = (b: Buy, block: number, logIndex: number) => b.block > block || (b.block === block && b.logIndex > logIndex)
  const buysAfterCreate = (l: Launch) => (buys.get(l.token) ?? []).filter((b) => after(b, l.block, l.logIndex))

  // (a) concentration of early outside buying
  const byAddr = new Map<string, { buys: number; launches: Set<string> }>()
  const launchesWithEarly = new Set<string>()
  let earlyOutsideBuys = 0
  // (b) follow-on buying after the first outside buy
  const further60: number[] = []
  const further10: number[] = []
  // (c) population for the identifiability sample
  const first60Outside: { tx: Hex; account: string; token: string }[] = []
  const creatorBuysInCreateTx: { tx: Hex; account: string; token: string }[] = []
  for (const l of cohort) {
    const bs = buysAfterCreate(l)
    const t0 = tsOf(l.block)
    for (const b of bs) {
      if (b.account === l.creator) {
        if (b.tx === l.tx) creatorBuysInCreateTx.push({ tx: b.tx, account: b.account, token: l.token })
        continue
      }
      if (tsOf(b.block) < t0 + 60) first60Outside.push({ tx: b.tx, account: b.account, token: l.token })
      if (b.block > l.block + 10) continue
      earlyOutsideBuys++
      launchesWithEarly.add(l.token)
      const e = byAddr.get(b.account) ?? { buys: 0, launches: new Set<string>() }
      e.buys++
      e.launches.add(l.token)
      byAddr.set(b.account, e)
    }
    const f = bs.find((b) => b.account !== l.creator)
    // same subset as launchesWithOutsideBuyer, and only where the 60 s after the first outside buy lie inside the window
    if (f && tsOf(f.block) < t0 + 3600 && tsOf(f.block) + 60 <= endTs) {
      const later = bs.filter((b) => after(b, f.block, f.logIndex) && b.account !== l.creator && b.account !== f.account)
      further60.push(new Set(later.filter((b) => tsOf(b.block) < tsOf(f.block) + 60).map((b) => b.account)).size)
      further10.push(new Set(later.filter((b) => b.block <= f.block + 10).map((b) => b.account)).size)
    }
  }
  const ranked = [...byAddr.entries()].sort((a, b) => b[1].buys - a[1].buys || b[1].launches.size - a[1].launches.size || (a[0] < b[0] ? -1 : 1))
  const topShare = (k: number) =>
    pct(
      ranked.slice(0, k).reduce((a, [, v]) => a + v.buys, 0),
      earlyOutsideBuys,
    )
  const repeat = (k: number) => {
    const addrs = ranked.filter(([, v]) => v.launches.size >= k)
    const touched = new Set<string>()
    for (const [, v] of addrs) for (const t of v.launches) touched.add(t)
    return { addresses: addrs.length, launchesTouched: touched.size, pctOfLaunchesWithEarlyOutsideBuy: pct(touched.size, launchesWithEarly.size) }
  }
  const codeKind = async (address: string) => {
    const code = (await retry(() => client.getCode({ address: address as Hex }))) ?? '0x'
    const bytes = (code.length - 2) / 2
    // 0xef0100 + address is an EIP-7702 delegation: still a key-controlled wallet, but it runs contract code
    return { codeBytes: bytes, kind: bytes === 0 ? 'wallet (no code)' : code.startsWith('0xef0100') ? 'wallet with EIP-7702 delegation' : 'contract' }
  }
  console.error('  fetching code for the ten busiest early outside buyers')
  const top10 = []
  for (const [address, v] of ranked.slice(0, 10)) top10.push({ address, earlyOutsideBuys: v.buys, launches: v.launches.size, ...(await codeKind(address)) })
  const earlyOutsideBuyers = {
    note: 'early = block <= creation block + 10; outside = account != creator; ranking is by number of early outside buys',
    earlyOutsideBuys,
    launchesWithEarlyOutsideBuy: launchesWithEarly.size,
    distinctAddresses: ranked.length,
    pctOfEarlyOutsideBuysByTop: { top1: topShare(1), top5: topShare(5), top10: topShare(10), top20: topShare(20) },
    addressesActiveInAtLeast: { launches2: repeat(2), launches5: repeat(5), launches20: repeat(20) },
    top10,
  }

  const f60 = sorted(further60)
  const followOn = {
    note: 'launches with a non-creator buy in their first hour; "further" = distinct accounts other than the creator and the first outside buyer, buying after the first outside buy',
    launchesUsed: further60.length,
    furtherBuyersWithin60Seconds: { median: quantile(f60, 0.5), p75: quantile(f60, 0.75), p90: round(quantile(f60, 0.9), 1), max: f60[f60.length - 1] ?? null },
    pctWithAtLeast1FurtherBuyerWithin10Blocks: pct(further10.filter((x) => x >= 1).length, further10.length),
    pctWithAtLeast3FurtherBuyersWithin10Blocks: pct(further10.filter((x) => x >= 3).length, further10.length),
    pctWithAtLeast1FurtherBuyerWithin60Seconds: pct(further60.filter((x) => x >= 1).length, further60.length),
    pctWithAtLeast3FurtherBuyersWithin60Seconds: pct(further60.filter((x) => x >= 3).length, further60.length),
  }

  // (c) does the event name the wallet that sent the transaction?
  const senderCheck = async (population: { tx: Hex; account: string; token: string }[], k: number) => {
    const chosen = pick(population, k, rand)
    const txs = new Map<Hex, { from: string; to: string | null }>()
    let i = 0
    for (const h of new Set(chosen.map((c) => c.tx))) {
      const t = await retry(() => client.getTransaction({ hash: h }))
      txs.set(h, { from: t.from.toLowerCase(), to: t.to ? t.to.toLowerCase() : null })
      if (++i % 50 === 0) console.error(`  transactions ${i}`)
    }
    const same = chosen.filter((c) => txs.get(c.tx)!.from === c.account)
    const direct = chosen.filter((c) => txs.get(c.tx)!.to === MANAGER.toLowerCase())
    const viaOther = new Map<string, number>()
    for (const c of chosen) {
      const to = txs.get(c.tx)!.to ?? 'contract creation'
      if (to !== MANAGER.toLowerCase()) viaOther.set(to, (viaOther.get(to) ?? 0) + 1)
    }
    return {
      population: population.length,
      sampled: chosen.length,
      accountEqualsTxSender: same.length,
      pctAccountEqualsTxSender: pct(same.length, chosen.length),
      txSentDirectlyToTokenManager2: direct.length,
      pctTxSentDirectlyToTokenManager2: pct(direct.length, chosen.length),
      accountEqualsSenderAndDirect: chosen.filter((c) => txs.get(c.tx)!.from === c.account && txs.get(c.tx)!.to === MANAGER.toLowerCase()).length,
      mostUsedOtherTxTargets: [...viaOther.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([to, purchases]) => ({ to, purchases })),
      examples: chosen.slice(0, 5).map((c) => ({ ...c, txFrom: txs.get(c.tx)!.from, txTo: txs.get(c.tx)!.to })),
    }
  }
  console.error('  fetching sampled transactions')
  const buyerIdentity = {
    note: 'seeded random samples; account = TokenPurchase.account; sender = from of the transaction that emitted the event',
    outsideBuysInFirst60Seconds: await senderCheck(first60Outside, BUYER_SAMPLE),
    creatorBuysInCreationTx: await senderCheck(creatorBuysInCreateTx, Math.min(100, BUYER_SAMPLE)),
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
    earlyOutsideBuyers,
    followOn,
    buyerIdentity,
    sample: pick(rows, SAMPLE, rand),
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
  const e = earlyOutsideBuyers
  console.log('\nEarly outside buyers (non-creator buys within 10 blocks of creation)')
  line('early outside buys / launches / distinct addresses', `${e.earlyOutsideBuys} / ${e.launchesWithEarlyOutsideBuy} / ${e.distinctAddresses}`)
  line(
    '% of those buys by top 1 / 5 / 10 / 20 addresses',
    `${e.pctOfEarlyOutsideBuysByTop.top1} / ${e.pctOfEarlyOutsideBuysByTop.top5} / ${e.pctOfEarlyOutsideBuysByTop.top10} / ${e.pctOfEarlyOutsideBuysByTop.top20}`,
  )
  for (const [k, v] of Object.entries(e.addressesActiveInAtLeast))
    line(`addresses early in ${k.replace('launches', '')}+ launches (% of such launches)`, `${v.addresses} (${v.pctOfLaunchesWithEarlyOutsideBuy}%)`)
  line(
    'top 10 by kind',
    Object.entries(e.top10.reduce<Record<string, number>>((a, t) => ((a[t.kind] = (a[t.kind] ?? 0) + 1), a), {}))
      .map(([k, v]) => `${v} ${k}`)
      .join(', '),
  )
  console.log('\nFollow-on buying after the first outside buy')
  line('launches used', followOn.launchesUsed)
  line('further buyers within 60 s: median / p75', `${followOn.furtherBuyersWithin60Seconds.median} / ${followOn.furtherBuyersWithin60Seconds.p75}`)
  line('% with >=1 / >=3 further buyers within 10 blocks', `${followOn.pctWithAtLeast1FurtherBuyerWithin10Blocks} / ${followOn.pctWithAtLeast3FurtherBuyersWithin10Blocks}`)
  console.log('\nIs the buyer named? (account == transaction sender)')
  const o = buyerIdentity.outsideBuysInFirst60Seconds
  line('outside buys in first 60 s: sampled / population', `${o.sampled} / ${o.population}`)
  line('% account == tx sender', o.pctAccountEqualsTxSender)
  line('% tx sent directly to TokenManager2', o.pctTxSentDirectlyToTokenManager2)
  line(
    'creator buys in creation tx: % account == tx sender',
    `${buyerIdentity.creatorBuysInCreationTx.pctAccountEqualsTxSender} (n=${buyerIdentity.creatorBuysInCreationTx.sampled})`,
  )
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
