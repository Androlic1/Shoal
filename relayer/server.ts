// The Shoal relayer: sends claims for ticket holders whose fresh address has
// no coin for gas, and is paid the fee the proof names. It sends no refunds:
// a failed round pays each wallet back to itself, by a call anyone may send
// from a wallet.
//
//   RPC_URL=...  SHOAL=0x...  REGISTRY=0x...  RELAYER_KEY=0x...  [FEE_BPS=100] [GIFT_WEI=20000000000000] [COVER_GAS=1] [GAS_PRICE_WEI=...]
//   [PORT=8787] [ORIGIN=*] [RUN_BUYS=1] [PRIVATE_RPC_URL=...] [RUN_KEY=0x...] [BUYS_PER_HOUR=30] [MAX_DELAY=3600]  npx tsx relayer/server.ts
//
// With RUN_BUYS it also makes the one buy of a round that named it as runner,
// when asked (POST /run). With PRIVATE_RPC_URL it hands that buy only to a
// private transaction endpoint, so that it is not seen in the public mempool
// before its block; for the round's first minutes nobody else may make the
// buy, so nobody can wrap it in a trade of their own. RUN_KEY is a separate
// key for buys, so that a buy that is slow to land never holds up claims.
//
// With MAX_DELAY it also holds a claim when asked, and sends it at
// a random moment within the time the sender named, so that the time of a
// payout says nothing about when its holder was at the keyboard.
//
// A round may keep its shares back for a time after its buy. Until that time
// a claim to be sent at once is refused, with the time in the answer; a claim
// handed over to be held is kept, and its random moment is counted from the
// time claims open, never before it. GET /quote names that time.
//
// With LAUNCH_SIGNER_KEY, on a test network whose OpenFour Core takes that
// key's signature, it also signs the creation of a sealed launch when asked
// (POST /launch-signature): a creation with this deployment's SealedOpening
// preset and amounts, whose opener is the wallet that will send it, and
// nothing else. It writes what it signs itself, from a name, a symbol, a
// sealed time, that wallet's address and, if the request names one, the
// number of a roster the launch is bound to; it refuses a roster that does
// not exist or that the wallet keeps. The key signs and holds nothing.
//   [LAUNCH_SIGNER_KEY=0x...] [LAUNCH_PRESET_ID=...] [LAUNCH_MAX_SUPPLY=...] [LAUNCH_SALE_AMOUNT=...] [LAUNCH_RAISE_AMOUNT=...]
//   [LAUNCHES_PER_ADDRESS=3] [LAUNCHES_PER_HOUR=20] [LOCAL_COPY=1 for a private copy of a chain that keeps its id]
//
// It never learns which ticket a request spends, and cannot change where the
// money goes. It does see the address of whoever connects to it; see THREAT_MODEL.md.
import http from 'node:http'
import { createPublicClient, createWalletClient, http as transport, isAddress, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { randomBytes } from 'node:crypto'
import {
  after,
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
import { LaunchLimit, LaunchRefused, makeLaunchSigner, type LaunchSignerOptions } from '../sdk/src/launch.js'
import { readRound } from '../sdk/src/round.js'
import { execute, executePrivately } from '../sdk/src/actions.js'
import { shoalAbi } from '../sdk/src/abi.js'

export type RelayerOptions = {
  rpcUrl: string
  shoal: Address
  /// OpenFour's Registry, used to ask what the fee's tokens sell for before coin is laid out for a claim.
  registry: Address
  key: Hex
  feeBps: number
  /// The most native coin added to a claim for the new address, in wei.
  gift: bigint
  /// Whether the fee must also pay for gas (default: yes), and the gas price to reckon with. The price is one
  /// number for as long as the relayer runs, so that its quote for a round never moves: the one given, or else
  /// the network's when the relayer starts.
  coverGas?: boolean
  gasPrice?: bigint
  origin: string
  /// Requests one address may make per minute.
  perMinute: number
  /// Make a round's buy when asked. The relayer pays the gas; it is paid by that round's claims.
  runBuys?: boolean
  /// Where to hand that buy, if not to the public node.
  privateRpcUrl?: string
  /// A key of its own for buys; the relayer's key if left out.
  runKey?: Hex
  /// The most buys it makes in an hour (default 30).
  buysPerHour?: number
  /// The longest it holds a request before sending it, in seconds; 0 or absent for never.
  maxDelay?: number
  /// Signs sealed launches, where the key and the deployment's preset are given and the chain is a test network.
  launch?: LaunchSignerOptions
}

const MAX_BODY = 16_384

export async function startRelayer(o: RelayerOptions, port: number): Promise<{ server: http.Server; info: RelayInfo }> {
  const account = privateKeyToAccount(o.key)
  const publicClient = createPublicClient({ transport: transport(o.rpcUrl) })
  const chainId = await publicClient.getChainId()
  const chain = { id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: { default: { http: [o.rpcUrl] } } }
  const wallet = createWalletClient({ account, chain, transport: transport(o.rpcUrl) })
  // A buy handed to a private endpoint may land late, and the public node does not know its nonce meanwhile.
  // On the relayer's own key that could push a claim aside, so private buys need a key of their own.
  if (o.runBuys && o.privateRpcUrl && !o.runKey) throw new Error('Set RUN_KEY: buys sent through a private endpoint need a key of their own.')
  const runAccount = o.runKey ? privateKeyToAccount(o.runKey) : account
  const runWallet = o.runKey ? createWalletClient({ account: runAccount, chain, transport: transport(o.rpcUrl) }) : wallet
  const info: RelayInfo = {
    chainId,
    shoal: o.shoal,
    relayer: account.address,
    feeBps: o.feeBps,
    gift: o.gift.toString(),
    runsBuys: o.runBuys === true,
    privateBuys: o.runBuys === true && !!o.privateRpcUrl,
    ...(o.runBuys === true ? { runner: runAccount.address } : {}),
    ...(o.maxDelay ? { maxDelay: o.maxDelay } : {}),
  }
  const ctx = {
    publicClient: createPublicClient({ chain, transport: transport(o.rpcUrl) }),
    wallet,
    shoal: o.shoal,
    registry: o.registry,
    chainId,
    feeBps: o.feeBps,
    gift: o.gift,
    coverGas: o.coverGas,
    gasPrice: o.gasPrice ?? (o.coverGas === false ? undefined : await publicClient.getGasPrice()),
  }

  const launches = makeLaunchSigner(ctx.publicClient, o.registry, o.shoal, o.launch ?? {})

  // One transaction at a time, so that nonces never collide.
  let queue: Promise<unknown> = Promise.resolve()
  const inOrder = <T>(job: () => Promise<T>): Promise<T> => {
    const next = queue.then(job, job)
    queue = next.catch(() => undefined)
    return next
  }

  // Requests held to be sent later, by a handle only their sender knows.
  const held = new Map<string, Held>()
  /// Requests given up on after the network failed them, kept so that a later question can find them paid on the chain.
  const givenUp = new Map<string, RelayRequest>()
  const MAX_HELD = 500
  const tried = new Map<string, number>()
  const buyTimes: number[] = []
  // Buys from a key of their own wait in their own line, apart from claims.
  let buyQueue: Promise<unknown> = Promise.resolve()
  const buysInOrder = <T>(job: () => Promise<T>): Promise<T> => {
    if (!o.runKey) return inOrder(job)
    const next = buyQueue.then(job, job)
    buyQueue = next.catch(() => undefined)
    return next
  }
  const seen = new Map<string, number[]>()
  const allowed = (who: string): boolean => {
    const now = Date.now()
    const recent = (seen.get(who) ?? []).filter((t) => now - t < 60_000)
    if (recent.length >= o.perMinute) {
      seen.set(who, recent)
      return false
    }
    recent.push(now)
    seen.set(who, recent)
    if (seen.size > 10_000) for (const [k, v] of seen) if (v.every((t) => now - t >= 60_000)) seen.delete(k)
    return true
  }

  const server = http.createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'access-control-allow-origin': o.origin,
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(body))
    }
    const [path, query = ''] = (req.url ?? '/').split('?')
    if (req.method === 'OPTIONS') return reply(204, {})
    if (req.method === 'GET' && path === '/info') return void launches.open().then((signsLaunches) => reply(200, { ...info, signsLaunches }))
    if (req.method === 'GET' && path === '/held') {
      const handle = new URLSearchParams(query).get('id') ?? ''
      const h = held.get(handle)
      if (!h) return reply(404, { error: 'No such held request.' })
      // A request given up on after the network failed it may have gone out all the same, and been mined later.
      const lost = h.state === 'dropped' ? givenUp.get(handle) : undefined
      if (!lost) return reply(200, h)
      return void alreadyPaid(ctx, lost)
        .catch(() => false)
        .then((paid) => {
          if (paid) {
            givenUp.delete(handle)
            delete h.error
            h.state = 'sent'
          }
          reply(200, h)
        })
    }
    const who = req.socket.remoteAddress ?? 'unknown'
    if (req.method === 'GET' && path === '/quote') {
      if (!allowed(who)) return reply(429, { error: 'Too many requests. Try again in a minute.' })
      const q = new URLSearchParams(query)
      const round = q.get('round') ?? ''
      const action = q.get('action')
      const part = q.get('part') ?? '0'
      if (!/^\d{1,30}$/.test(round) || action !== 'claim' || !/^[0-7]$/.test(part)) return reply(400, { error: 'Bad request.' })
      readRound(ctx.publicClient, o.shoal, BigInt(round))
        .then((r) => {
          if (r.state !== 'Bought') throw new Error('wrong state')
          return quoteSpend({ ...ctx, relayer: account.address }, r, action, q.get('gift') === '1', Number(part))
        })
        .then(
          (quote) => reply(200, { fee: quote.fee.toString(), gift: quote.gift.toString(), ...(quote.opensAt ? { claimsOpenAt: quote.opensAt } : {}) }),
          (e: unknown) => reply(400, { error: e instanceof RelayRefused ? e.message : 'No quote for this round.' }),
        )
      return
    }
    const wantsRun = path === '/run' && o.runBuys === true
    const wantsLaunch = path === '/launch-signature'
    if (req.method !== 'POST' || (path !== '/relay' && !wantsRun && !wantsLaunch)) return reply(404, { error: 'Not found.' })
    if (!allowed(who)) return reply(429, { error: 'Too many requests. Try again in a minute.' })

    let size = 0
    const chunks: Buffer[] = []
    let over = false
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        over = true
        chunks.length = 0
      } else if (!over) chunks.push(c)
    })
    req.on('error', () => reply(400, { error: 'Bad request.' }))
    req.on('end', () => {
      if (over) return reply(413, { error: 'Request too large.' })
      let body: RelayRequest
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as RelayRequest
      } catch {
        return reply(400, { error: 'The request is not JSON.' })
      }
      if (wantsLaunch) {
        launches.sign(who, body).then(
          (signed) => reply(200, signed),
          (e: unknown) => {
            if (e instanceof LaunchLimit) return reply(429, { error: e.message })
            if (e instanceof LaunchRefused) return reply(400, { error: e.message })
            console.error('launch signature failed:', (e as Error).message)
            reply(502, { error: 'The relayer could not sign the launch.' })
          },
        )
        return
      }
      if (wantsRun) {
        const round = (body as unknown as { round?: unknown }).round
        if (typeof round !== 'string' || !/^\d{1,30}$/.test(round)) return reply(400, { error: 'Bad request.' })
        const id = BigInt(round)
        // One spelling per round. A request holds the round and a place in the hour's
        // budget from the moment it arrives, so that two at once cannot both get through;
        // both are given back unless a transaction is in fact sent, so that asking for
        // buys that cannot be made uses up nothing.
        const key = id.toString()
        const now = Date.now()
        if (now - (tried.get(key) ?? 0) < 60_000) return reply(429, { error: 'This buy was just tried. Try again in a minute.' })
        while (buyTimes.length && now - buyTimes[0]! > 3_600_000) buyTimes.shift()
        if (buyTimes.length >= (o.buysPerHour ?? 30)) return reply(429, { error: 'The relayer has made its buys for this hour.' })
        tried.set(key, now)
        buyTimes.push(now)
        if (tried.size > 10_000) for (const [k, t] of tried) if (now - t >= 60_000) tried.delete(k)
        const giveBack = () => {
          const at = buyTimes.indexOf(now)
          if (at >= 0) buyTimes.splice(at, 1)
          // A short pause only, so that the same question is not asked in a loop.
          tried.set(key, now - 55_000)
        }
        buysInOrder(async () => {
          try {
            const r = await readRound(ctx.publicClient, o.shoal, id)
            if (r.state !== 'Ready') throw new RelayRefused('This round is not waiting for its buy.')
            // Only rounds that asked for this relayer: their opener chose to have the buy made here.
            if (r.runner?.toLowerCase() !== runAccount.address.toLowerCase()) throw new RelayRefused('This round did not name this relayer as its runner.')
            // A buy the chain would refuse now, as when the price is past the round's limit, is not sent.
            await ctx.publicClient.simulateContract({ address: o.shoal, abi: shoalAbi, functionName: 'execute', args: [id], account: runAccount }).catch(() => {
              throw new RelayRefused("The buy cannot be made right now; the price may be past the round's limit.")
            })
          } catch (e) {
            giveBack()
            throw e
          }
          const c = { publicClient: ctx.publicClient, wallet: runWallet, shoal: o.shoal }
          return o.privateRpcUrl ? executePrivately(c, id, o.privateRpcUrl) : execute(c, id)
        }).then(
          (hash) => reply(200, { hash }),
          (e: unknown) => {
            if (e instanceof RelayRefused) return reply(400, { error: e.message })
            console.error('buy failed:', (e as Error).message)
            reply(502, { error: 'The relayer could not make the buy.' })
          },
        )
        return
      }
      const within = body !== null && typeof body === 'object' ? (body as unknown as { within?: unknown }).within : undefined
      if (within !== undefined) {
        if (!o.maxDelay) return reply(400, { error: 'This relayer does not hold requests.' })
        if (typeof within !== 'number' || !Number.isFinite(within) || within < 1 || within > o.maxDelay)
          return reply(400, { error: `A request can be held for up to ${o.maxDelay} seconds.` })
        if ([...held.values()].filter((h) => h.state === 'waiting').length >= MAX_HELD)
          return reply(429, { error: 'The relayer is holding as many requests as it will. Try again later.' })
        // Checked in full now, so that nothing hopeless is held, and again when it is sent.
        inOrder(() => relay(ctx, body, true))
          .then(() => requestOpensIn(ctx, body))
          .then(
            (opensIn) => {
              if (opensIn > MAX_HOLD_AHEAD) return reply(400, { error: TOO_FAR_AHEAD })
              const handle = randomBytes(16).toString('hex')
              // Where the round keeps its shares back, the moment is picked after claims open.
              const wait = opensIn * 1000 + randomDelay(within)
              const entry: Held = { state: 'waiting', by: Math.ceil(Date.now() / 1000) + opensIn + Math.ceil(within) }
              held.set(handle, entry)
              const send = (triesLeft: number, fails: number): Promise<void> =>
                inOrder(() => relay(ctx, body)).then(
                  (hash) => void Object.assign(entry, { state: 'sent', hash }),
                  async (e: unknown) => {
                    // The chain's clock can run behind this one: wait out what is left, a few times at most.
                    if (e instanceof ClaimsNotOpen && triesLeft > 0) return after((e.opensIn + 2) * 1000, () => void send(triesLeft - 1, fails))
                    // A failure of the network is tried again; a transaction that went out all the same is found on the chain.
                    const then = await afterFailure(ctx, body, e, fails + 1)
                    if (then === 'sent') return void Object.assign(entry, { state: 'sent' })
                    if (then === 'again') return after(15_000, () => void send(triesLeft, fails + 1))
                    if (!(e instanceof RelayRefused)) givenUp.set(handle, body)
                    Object.assign(entry, { state: 'dropped', error: e instanceof RelayRefused ? e.message : 'The relayer could not send this request.' })
                  },
                )
              after(wait, () => void send(5, 0))
              // What became of a request is kept for a day.
              after(wait + 86_400_000, () => void held.delete(handle))
              reply(202, { held: handle, by: entry.by })
            },
            (e: unknown) => {
              if (e instanceof RelayRefused) return reply(400, { error: e.message })
              console.error('check failed:', (e as Error).message)
              reply(502, { error: 'The relayer could not check the request.' })
            },
          )
        return
      }
      inOrder(() => relay(ctx, body)).then(
        (hash) => reply(200, { hash }),
        (e: unknown) => {
          if (e instanceof RelayRefused) return reply(400, { error: e.message })
          console.error('relay failed:', (e as Error).message)
          reply(502, { error: 'The relayer could not send the transaction.' })
        },
      )
    })
  })
  await new Promise<void>((ok) => server.listen(port, ok))
  return { server, info }
}

const isMain = process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href
if (isMain) {
  const need = (name: string): string => {
    const v = process.env[name]
    if (!v) {
      console.error(`Set ${name}.`)
      process.exit(2)
    }
    return v
  }
  const shoal = need('SHOAL')
  const registry = need('REGISTRY')
  const key = need('RELAYER_KEY')
  if (!isAddress(shoal)) {
    console.error('SHOAL is not an address.')
    process.exit(2)
  }
  if (!isAddress(registry)) {
    console.error('REGISTRY is not an address.')
    process.exit(2)
  }
  if (!/^\d{1,30}$/.test(process.env.GIFT_WEI ?? '0')) {
    console.error('GIFT_WEI must be a whole number of wei.')
    process.exit(2)
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
    console.error('RELAYER_KEY is not a private key.')
    process.exit(2)
  }
  const feeBps = Number(process.env.FEE_BPS ?? 100)
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 1000) {
    console.error('FEE_BPS must be a whole number from 0 to 1000.')
    process.exit(2)
  }
  const whole = (name: string): bigint | undefined => (/^\d{1,60}$/.test(process.env[name] ?? '') ? BigInt(process.env[name]!) : undefined)
  const launchKey = process.env.LAUNCH_SIGNER_KEY
  if (launchKey !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(launchKey)) {
    console.error('LAUNCH_SIGNER_KEY is not a private key.')
    process.exit(2)
  }
  const [presetId, maxSupply, saleAmount, raiseAmount] = [whole('LAUNCH_PRESET_ID'), whole('LAUNCH_MAX_SUPPLY'), whole('LAUNCH_SALE_AMOUNT'), whole('LAUNCH_RAISE_AMOUNT')]
  const signing =
    presetId !== undefined && maxSupply !== undefined && saleAmount !== undefined && raiseAmount !== undefined ? { presetId, maxSupply, saleAmount, raiseAmount } : undefined
  if (launchKey && !signing) {
    console.error('With LAUNCH_SIGNER_KEY set LAUNCH_PRESET_ID, LAUNCH_MAX_SUPPLY, LAUNCH_SALE_AMOUNT and LAUNCH_RAISE_AMOUNT.')
    process.exit(2)
  }
  const port = Number(process.env.PORT ?? 8787)
  const { info } = await startRelayer(
    {
      rpcUrl: need('RPC_URL'),
      shoal,
      registry,
      key: key as Hex,
      feeBps,
      gift: BigInt(process.env.GIFT_WEI ?? '20000000000000'),
      coverGas: process.env.COVER_GAS !== '0',
      gasPrice: /^\d{1,30}$/.test(process.env.GAS_PRICE_WEI ?? '') ? BigInt(process.env.GAS_PRICE_WEI!) : undefined,
      origin: process.env.ORIGIN ?? '*',
      perMinute: Number(process.env.PER_MINUTE ?? 20),
      runBuys: process.env.RUN_BUYS === '1',
      privateRpcUrl: process.env.PRIVATE_RPC_URL || undefined,
      runKey: /^0x[0-9a-fA-F]{64}$/.test(process.env.RUN_KEY ?? '') ? (process.env.RUN_KEY as Hex) : undefined,
      buysPerHour: /^\d{1,6}$/.test(process.env.BUYS_PER_HOUR ?? '') ? Number(process.env.BUYS_PER_HOUR) : undefined,
      maxDelay: /^\d{1,6}$/.test(process.env.MAX_DELAY ?? '') ? Number(process.env.MAX_DELAY) : undefined,
      launch: {
        key: launchKey as Hex | undefined,
        signing,
        perAddress: /^\d{1,6}$/.test(process.env.LAUNCHES_PER_ADDRESS ?? '') ? Number(process.env.LAUNCHES_PER_ADDRESS) : undefined,
        perHour: /^\d{1,6}$/.test(process.env.LAUNCHES_PER_HOUR ?? '') ? Number(process.env.LAUNCHES_PER_HOUR) : undefined,
        localCopy: process.env.LOCAL_COPY === '1',
      },
    },
    port,
  )
  console.log(
    `Shoal relayer ${info.relayer} on chain ${info.chainId}, fee ${info.feeBps / 100}%, gift up to ${info.gift} wei, port ${port}${info.runsBuys ? `, makes buys${info.privateBuys ? ' through a private endpoint' : ''}` : ''}`,
  )
}
