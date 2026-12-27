// The relayer as a Cloudflare Worker: the same checks and the same answers as
// relayer/server.ts, for a host that keeps no process running.
//
// One Durable Object takes every request, so transactions leave one at a time
// and nonces never collide. A request that is to be sent later is kept in the
// object's storage and sent by its alarm, so it does not depend on a tab or a
// process staying open. What became of it is kept for a day; the request
// itself is deleted as soon as it is sent or dropped.
//
// A round may keep its shares back for a time after its buy. Until then a
// claim to be sent at once is refused, with the time in the answer; a held
// claim's moment is counted from the time claims open, never before it.
//
// It makes a round's buy when asked (`/run`), for rounds that named it as runner, from its one key.
// Buys through a private endpoint, which need a key of their own, stay with relayer/server.ts.
//
// With the secret LAUNCH_SIGNER_KEY, on a test network whose OpenFour Core takes that key's signature, it signs
// the creation of a sealed launch when asked (`/launch-signature`): this deployment's SealedOpening preset and
// amounts, with the wallet that will send it as opener, bound to the roster the request names if it names one, and
// nothing else. See relayer/server.ts.
//
//   npx wrangler deploy --config relayer/wrangler.toml
//   npx wrangler secret put RELAYER_KEY --config relayer/wrangler.toml
//   npx wrangler secret put LAUNCH_SIGNER_KEY --config relayer/wrangler.toml
import { DurableObject } from 'cloudflare:workers'
import { createPublicClient, createWalletClient, http, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import {
  ClaimsNotOpen,
  afterFailure,
  alreadyPaid,
  MAX_HOLD_AHEAD,
  quoteSpend,
  randomDelay,
  relay,
  RelayRefused,
  requestOpensIn,
  TOO_FAR_AHEAD,
  type Held,
  type RelayInfo,
  type RelayRequest,
} from '../sdk/src/relay.js'
import { LaunchLimit, LaunchRefused, makeLaunchSigner } from '../sdk/src/launch.js'
import { readRound } from '../sdk/src/round.js'
import { execute } from '../sdk/src/actions.js'
import { shoalAbi } from '../sdk/src/abi.js'

export interface Env {
  RELAYER: DurableObjectNamespace<Relayer>
  /// The relayer's key. A secret, never in the configuration file.
  RELAYER_KEY: string
  RPC_URL: string
  SHOAL: string
  REGISTRY: string
  FEE_BPS?: string
  GIFT_WEI?: string
  /// "0" when the fee does not have to pay for gas, as on a test network.
  COVER_GAS?: string
  /// The gas price the fee is reckoned with where it pays for gas, in wei. Set it, so that the quote for a
  /// round is the same at every moment; without it the network's price of the moment is used.
  GAS_PRICE_WEI?: string
  /// The lowest gas price a transaction is sent at; 0.1 gwei if not set.
  MIN_SEND_PRICE_WEI?: string
  ORIGIN?: string
  PER_MINUTE?: string
  /// The longest a request is held, in seconds.
  MAX_DELAY?: string
  /// "1" to make a round's buy when asked, and the most buys in an hour (default 30).
  RUN_BUYS?: string
  BUYS_PER_HOUR?: string
  /// The key that signs sealed launches. A secret, never in the configuration file; without it none is signed.
  LAUNCH_SIGNER_KEY?: string
  /// The deployment's SealedOpening preset and the amounts its validator accepts.
  LAUNCH_PRESET_ID?: string
  LAUNCH_MAX_SUPPLY?: string
  LAUNCH_SALE_AMOUNT?: string
  LAUNCH_RAISE_AMOUNT?: string
  /// Signatures an hour for one address (default 3), and in all (default 20).
  LAUNCHES_PER_ADDRESS?: string
  LAUNCHES_PER_HOUR?: string
}

const MAX_BODY = 16_384
const MAX_HELD = 500
const DAY = 86_400_000

type Kept = Held & { due: number; body?: RelayRequest; tries?: number; fails?: number }
/// How long a held request waits after the network failed it, in milliseconds.
const AGAIN_AFTER = 15_000

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.RELAYER.get(env.RELAYER.idFromName('relayer')).fetch(request)
  },
}

export class Relayer extends DurableObject<Env> {
  private made?: Promise<{ info: RelayInfo; ctx: Parameters<typeof relay>[0]; relayer: Address; launches: ReturnType<typeof makeLaunchSigner> }>
  private queue: Promise<unknown> = Promise.resolve()
  private seen = new Map<string, number[]>()
  private tried = new Map<string, number>()
  private buyTimes: number[] = []

  private setup() {
    this.made ??= (async () => {
      const env = this.env
      if (!/^0x[0-9a-fA-F]{64}$/.test(env.RELAYER_KEY ?? '')) throw new Error('RELAYER_KEY is not set.')
      const account = privateKeyToAccount(env.RELAYER_KEY as Hex)
      const chainId = await createPublicClient({ transport: http(env.RPC_URL) }).getChainId()
      const chain = { id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: { default: { http: [env.RPC_URL] } } }
      const feeBps = Number(env.FEE_BPS ?? 100)
      const gift = BigInt(/^\d{1,30}$/.test(env.GIFT_WEI ?? '') ? env.GIFT_WEI! : '20000000000000')
      const maxDelay = /^\d{1,6}$/.test(env.MAX_DELAY ?? '') ? Number(env.MAX_DELAY) : 0
      const info: RelayInfo = {
        chainId,
        shoal: env.SHOAL as Address,
        relayer: account.address,
        feeBps,
        gift: gift.toString(),
        runsBuys: env.RUN_BUYS === '1',
        privateBuys: false,
        ...(env.RUN_BUYS === '1' ? { runner: account.address } : {}),
        ...(maxDelay ? { maxDelay } : {}),
      }
      const ctx = {
        publicClient: createPublicClient({ chain, transport: http(env.RPC_URL) }),
        wallet: createWalletClient({ account, chain, transport: http(env.RPC_URL) }),
        shoal: env.SHOAL as Address,
        registry: env.REGISTRY as Address,
        chainId,
        feeBps,
        gift,
        coverGas: env.COVER_GAS !== '0',
        ...(/^\d{1,30}$/.test(env.GAS_PRICE_WEI ?? '') ? { gasPrice: BigInt(env.GAS_PRICE_WEI!) } : {}),
        ...(/^\d{1,30}$/.test(env.MIN_SEND_PRICE_WEI ?? '') ? { minSendPrice: BigInt(env.MIN_SEND_PRICE_WEI!) } : {}),
      } as Parameters<typeof relay>[0]
      const whole = (v: string | undefined): bigint | undefined => (/^\d{1,60}$/.test(v ?? '') ? BigInt(v!) : undefined)
      const [presetId, maxSupply, saleAmount, raiseAmount] = [
        whole(env.LAUNCH_PRESET_ID),
        whole(env.LAUNCH_MAX_SUPPLY),
        whole(env.LAUNCH_SALE_AMOUNT),
        whole(env.LAUNCH_RAISE_AMOUNT),
      ]
      const launches = makeLaunchSigner(ctx.publicClient, env.REGISTRY as Address, env.SHOAL as Address, {
        key: /^0x[0-9a-fA-F]{64}$/.test(env.LAUNCH_SIGNER_KEY ?? '') ? (env.LAUNCH_SIGNER_KEY as Hex) : undefined,
        signing:
          presetId !== undefined && maxSupply !== undefined && saleAmount !== undefined && raiseAmount !== undefined ? { presetId, maxSupply, saleAmount, raiseAmount } : undefined,
        perAddress: /^\d{1,6}$/.test(env.LAUNCHES_PER_ADDRESS ?? '') ? Number(env.LAUNCHES_PER_ADDRESS) : undefined,
        perHour: /^\d{1,6}$/.test(env.LAUNCHES_PER_HOUR ?? '') ? Number(env.LAUNCHES_PER_HOUR) : undefined,
      })
      return { info, ctx, relayer: account.address, launches }
    })()
    // A failed start, as when the node did not answer, is tried again by the next request.
    this.made.catch(() => (this.made = undefined))
    return this.made
  }

  /// One transaction at a time.
  private inOrder<T>(job: () => Promise<T>): Promise<T> {
    const next = this.queue.then(job, job)
    this.queue = next.catch(() => undefined)
    return next
  }

  private allowed(who: string): boolean {
    const most = Number(this.env.PER_MINUTE ?? 20)
    const now = Date.now()
    const recent = (this.seen.get(who) ?? []).filter((t) => now - t < 60_000)
    if (recent.length >= most) {
      this.seen.set(who, recent)
      return false
    }
    recent.push(now)
    this.seen.set(who, recent)
    if (this.seen.size > 10_000) for (const [k, v] of this.seen) if (v.every((t) => now - t >= 60_000)) this.seen.delete(k)
    return true
  }

  async fetch(request: Request): Promise<Response> {
    const reply = (status: number, body: unknown) =>
      new Response(status === 204 ? null : JSON.stringify(body), {
        status,
        headers: {
          'content-type': 'application/json',
          'access-control-allow-origin': this.env.ORIGIN ?? '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'content-type',
          'cache-control': 'no-store',
        },
      })
    const url = new URL(request.url)
    const path = url.pathname
    if (request.method === 'OPTIONS') return reply(204, {})
    let made
    try {
      made = await this.setup()
    } catch {
      return reply(503, { error: 'The relayer is not set up, or its node did not answer.' })
    }
    const { info, ctx, relayer, launches } = made
    if (request.method === 'GET' && path === '/info') return reply(200, { ...info, signsLaunches: await launches.open() })
    if (request.method === 'GET' && path === '/')
      return reply(200, {
        service: 'Shoal relayer',
        what: 'Sends claims of Shoal tickets, so that the paying wallet never appears beside the receiving address. It holds no tickets and cannot change where a payout goes.',
        routes: ['GET /info', 'GET /quote', 'POST /relay', 'GET /held', 'POST /run', 'POST /launch-signature', 'GET /health'],
        source: 'https://github.com/Androlic1/Shoal/blob/main/relayer/worker.ts',
      })
    if (request.method === 'GET' && path === '/health') {
      try {
        const [block, coin] = await Promise.all([ctx.publicClient.getBlockNumber(), ctx.publicClient.getBalance({ address: relayer })])
        return reply(200, { ok: coin > 0n, block: block.toString(), relayer, coin: coin.toString() })
      } catch {
        return reply(503, { ok: false, error: 'The node did not answer.' })
      }
    }
    if (request.method === 'GET' && path === '/held') {
      const id = url.searchParams.get('id') ?? ''
      const h = /^[0-9a-f]{32}$/.test(id) ? await this.ctx.storage.get<Kept>(`held:${id}`) : undefined
      if (!h) return reply(404, { error: 'No such held request.' })
      // A request given up on after the network failed it may have gone out all the same, and been mined later.
      if (h.state === 'dropped' && h.body && (await alreadyPaid(made.ctx, h.body).catch(() => false))) {
        await this.ctx.storage.put(`held:${id}`, { state: 'sent', by: h.by, due: h.due } satisfies Kept)
        return reply(200, { state: 'sent', by: h.by })
      }
      return reply(200, { state: h.state, by: h.by, ...(h.hash ? { hash: h.hash } : {}), ...(h.error ? { error: h.error } : {}) })
    }
    const who = request.headers.get('cf-connecting-ip') ?? 'unknown'
    if (request.method === 'GET' && path === '/quote') {
      if (!this.allowed(who)) return reply(429, { error: 'Too many requests. Try again in a minute.' })
      const round = url.searchParams.get('round') ?? ''
      const action = url.searchParams.get('action')
      const part = url.searchParams.get('part') ?? '0'
      if (!/^\d{1,30}$/.test(round) || action !== 'claim' || !/^[0-7]$/.test(part)) return reply(400, { error: 'Bad request.' })
      try {
        const r = await readRound(ctx.publicClient, info.shoal, BigInt(round))
        if (r.state !== 'Bought') throw new Error('wrong state')
        const quote = await quoteSpend({ ...ctx, relayer }, r, action, url.searchParams.get('gift') === '1', Number(part))
        return reply(200, { fee: quote.fee.toString(), gift: quote.gift.toString(), ...(quote.opensAt ? { claimsOpenAt: quote.opensAt } : {}) })
      } catch (e) {
        return reply(400, { error: e instanceof RelayRefused ? e.message : 'No quote for this round.' })
      }
    }
    const wantsRun = path === '/run' && info.runsBuys
    const wantsLaunch = path === '/launch-signature'
    if (request.method !== 'POST' || (path !== '/relay' && !wantsRun && !wantsLaunch)) return reply(404, { error: 'Not found.' })
    if (!this.allowed(who)) return reply(429, { error: 'Too many requests. Try again in a minute.' })

    const text = await request.text().catch(() => null)
    if (text === null) return reply(400, { error: 'Bad request.' })
    if (new TextEncoder().encode(text).length > MAX_BODY) return reply(413, { error: 'Request too large.' })
    let body: RelayRequest
    try {
      body = JSON.parse(text) as RelayRequest
    } catch {
      return reply(400, { error: 'The request is not JSON.' })
    }
    if (wantsLaunch) {
      try {
        return reply(200, await launches.sign(who, body))
      } catch (e) {
        if (e instanceof LaunchLimit) return reply(429, { error: e.message })
        if (e instanceof LaunchRefused) return reply(400, { error: e.message })
        console.error('launch signature failed:', (e as Error).message)
        return reply(502, { error: 'The relayer could not sign the launch.' })
      }
    }
    if (wantsRun) {
      const round = body !== null && typeof body === 'object' ? (body as unknown as { round?: unknown }).round : undefined
      if (typeof round !== 'string' || !/^\d{1,30}$/.test(round)) return reply(400, { error: 'Bad request.' })
      const id = BigInt(round)
      // One spelling per round. A request holds the round and a place in the hour's budget from the moment it
      // arrives, so that two at once cannot both get through; both are given back unless a transaction is sent.
      const key = id.toString()
      const now = Date.now()
      if (now - (this.tried.get(key) ?? 0) < 60_000) return reply(429, { error: 'This buy was just tried. Try again in a minute.' })
      while (this.buyTimes.length && now - this.buyTimes[0]! > 3_600_000) this.buyTimes.shift()
      if (this.buyTimes.length >= Number(this.env.BUYS_PER_HOUR ?? 30)) return reply(429, { error: 'The relayer has made its buys for this hour.' })
      this.tried.set(key, now)
      this.buyTimes.push(now)
      if (this.tried.size > 10_000) for (const [k, t] of this.tried) if (now - t >= 60_000) this.tried.delete(k)
      const giveBack = () => {
        const at = this.buyTimes.indexOf(now)
        if (at >= 0) this.buyTimes.splice(at, 1)
        this.tried.set(key, now - 55_000)
      }
      try {
        const hash = await this.inOrder(async () => {
          try {
            const r = await readRound(ctx.publicClient, info.shoal, id)
            if (r.state !== 'Ready') throw new RelayRefused('This round is not waiting for its buy.')
            // Only rounds that asked for this relayer: their opener chose to have the buy made here.
            if (r.runner?.toLowerCase() !== relayer.toLowerCase()) throw new RelayRefused('This round did not name this relayer as its runner.')
            // A buy the chain would refuse now, as when the price is past the round's limit, is not sent.
            await ctx.publicClient.simulateContract({ address: info.shoal, abi: shoalAbi, functionName: 'execute', args: [id], account: ctx.wallet.account! }).catch(() => {
              throw new RelayRefused("The buy cannot be made right now; the price may be past the round's limit.")
            })
          } catch (e) {
            giveBack()
            throw e
          }
          return execute({ publicClient: ctx.publicClient, wallet: ctx.wallet, shoal: info.shoal }, id)
        })
        return reply(200, { hash })
      } catch (e) {
        if (e instanceof RelayRefused) return reply(400, { error: e.message })
        console.error('buy failed:', (e as Error).message)
        return reply(502, { error: 'The relayer could not make the buy.' })
      }
    }
    const within = body !== null && typeof body === 'object' ? (body as unknown as { within?: unknown }).within : undefined
    if (within !== undefined) {
      if (!info.maxDelay) return reply(400, { error: 'This relayer does not hold requests.' })
      if (typeof within !== 'number' || !Number.isFinite(within) || within < 1 || within > info.maxDelay)
        return reply(400, { error: `A request can be held for up to ${info.maxDelay} seconds.` })
      const all = await this.ctx.storage.list<Kept>({ prefix: 'held:' })
      if ([...all.values()].filter((h) => h.state === 'waiting').length >= MAX_HELD)
        return reply(429, { error: 'The relayer is holding as many requests as it will. Try again later.' })
      // Checked in full now, so that nothing hopeless is held, and again when it is sent.
      let opensIn = 0
      try {
        await this.inOrder(() => relay(ctx, body, true))
        opensIn = await requestOpensIn(ctx, body)
      } catch (e) {
        if (e instanceof RelayRefused) return reply(400, { error: e.message })
        console.error('check failed:', (e as Error).message)
        return reply(502, { error: 'The relayer could not check the request.' })
      }
      if (opensIn > MAX_HOLD_AHEAD) return reply(400, { error: TOO_FAR_AHEAD })
      const handle = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')
      // Where the round keeps its shares back, the moment is picked after claims open.
      const due = Date.now() + opensIn * 1000 + randomDelay(within)
      const entry: Kept = { state: 'waiting', by: Math.ceil(Date.now() / 1000) + opensIn + Math.ceil(within), due, body }
      await this.ctx.storage.put(`held:${handle}`, entry)
      const alarm = await this.ctx.storage.getAlarm()
      if (alarm === null || alarm > due) await this.ctx.storage.setAlarm(due)
      return reply(202, { held: handle, by: entry.by })
    }
    try {
      return reply(200, { hash: await this.inOrder(() => relay(ctx, body)) })
    } catch (e) {
      if (e instanceof RelayRefused) return reply(400, { error: e.message })
      console.error('relay failed:', (e as Error).message)
      return reply(502, { error: 'The relayer could not send the transaction.' })
    }
  }

  /// Sends what is due, forgets what is a day old, and wakes again for the next.
  async alarm(): Promise<void> {
    const { ctx } = await this.setup()
    const now = Date.now()
    const all = await this.ctx.storage.list<Kept>({ prefix: 'held:' })
    let next = Infinity
    for (const [key, h] of all) {
      if (h.state === 'waiting' && h.due <= now && h.body) {
        const body = h.body
        const done: Kept = await this.inOrder(() => relay(ctx, body)).then(
          (hash): Kept => ({ state: 'sent', by: h.by, due: h.due, hash }),
          async (e: unknown): Promise<Kept> => {
            // The chain's clock can run behind this one: the request waits out what is left, a few times at most.
            if (e instanceof ClaimsNotOpen && (h.tries ?? 0) < 5) return { ...h, due: Date.now() + (e.opensIn + 2) * 1000, tries: (h.tries ?? 0) + 1 }
            // A failure of the network is tried again; a transaction that went out all the same is found on the chain.
            const fails = (h.fails ?? 0) + 1
            const then = await afterFailure(ctx, body, e, fails)
            if (then === 'sent') return { state: 'sent', by: h.by, due: h.due }
            if (then === 'again') return { ...h, due: Date.now() + AGAIN_AFTER, fails }
            return e instanceof RelayRefused
              ? { state: 'dropped', by: h.by, due: h.due, error: e.message }
              : { state: 'dropped', by: h.by, due: h.due, body, error: 'The relayer could not send this request.' }
          },
        )
        await this.ctx.storage.put(key, done)
        next = Math.min(next, done.state === 'waiting' ? done.due : h.due + DAY)
      } else if (h.state === 'waiting') next = Math.min(next, h.due)
      else if (h.due + DAY <= now) await this.ctx.storage.delete(key)
      else next = Math.min(next, h.due + DAY)
    }
    if (next !== Infinity) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000))
  }
}
