// The relayer as a service, over HTTP, against a local copy of BNB Chain that
// scripts/local.ts has set up (round 1 is bought; demo wallet 1 holds tickets).
//   RPC=http://127.0.0.1:8547 npx tsx scripts/relayer-test.ts
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createPublicClient, createTestClient, createWalletClient, erc20Abi, http, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { startRelayer } from '../relayer/server.js'
import * as sdk from '../sdk/src/index.js'

const RPC = process.env.RPC ?? 'http://127.0.0.1:8547'
const net = JSON.parse(readFileSync(new URL('../web/src/deployments/local.generated.json', import.meta.url), 'utf8')) as {
  chainId: number
  shoal: Address
  registry: Address
  tokens: { address: Address }[]
  demo: { relayerKey: Hex; wallets: Hex[] }
}
const ARTIFACTS = { base: new URL('../web/public/artifacts', import.meta.url).pathname }
const publicClient = createPublicClient({ transport: http(RPC) })
let failures = 0
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
  if (!ok) failures++
}

const PORT = 8799
const GIFT = 20_000_000_000_000n
const { server, info } = await startRelayer(
  { rpcUrl: RPC, shoal: net.shoal, registry: net.registry, key: net.demo.relayerKey, feeBps: 100, gift: GIFT, gasPrice: 50_000_000n, origin: 'https://example.org', perMinute: 30 },
  PORT,
)
const base = `http://127.0.0.1:${PORT}`
const client = new sdk.RelayerClient(base)

try {
  const got = await client.info()
  check('GET /info tells who the relayer is and what it asks', got.relayer === info.relayer && got.feeBps === 100 && got.gift === GIFT.toString() && got.chainId === net.chainId)
  const head = await fetch(`${base}/info`)
  check(
    'Answers carry the allowed origin and are not cached',
    head.headers.get('access-control-allow-origin') === 'https://example.org' && head.headers.get('cache-control') === 'no-store',
  )
  check('A pre-flight request is answered', (await fetch(`${base}/relay`, { method: 'OPTIONS' })).status === 204)
  check('An unknown path is 404', (await fetch(`${base}/nothing`)).status === 404)

  const id = 1n
  const round = await sdk.readRound(publicClient, net.shoal, id)
  const tickets = await sdk.readTickets(publicClient, net.shoal, id)
  const account = privateKeyToAccount(net.demo.wallets[1]!)
  const vault = sdk.vaultFromSignature(await account.signMessage({ message: sdk.vaultMessage(net.chainId, net.shoal) }), net.chainId, net.shoal)
  const mine = sdk.findTickets(vault, id, tickets)
  check('Demo wallet 2 holds two tickets in round 1', mine.length === 2)

  const quote = await client.quote(id, 'claim', true)
  const plain = await client.quote(id, 'claim', false)
  check('GET /quote prices a claim with a gift', quote.gift === GIFT && quote.fee > plain.fee && plain.gift === 0n)
  check('GET /quote refuses nonsense', (await fetch(`${base}/quote?round=abc&action=claim`)).status === 400 && (await fetch(`${base}/quote?round=1&action=steal`)).status === 400)
  check(
    'GET /quote refuses a round that does not exist, or is in another state',
    (await fetch(`${base}/quote?round=999&action=claim&gift=1`)).status === 400 && (await fetch(`${base}/quote?round=1&action=refund`)).status === 400,
  )

  const to = privateKeyToAccount(generatePrivateKey()).address
  const proof = await sdk.proveSpend(
    mine[0]!.identity,
    tickets,
    { chainId: net.chainId, shoal: net.shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: info.relayer, ...quote },
    ARTIFACTS,
  )
  const req = sdk.relayRequest(net.chainId, net.shoal, id, 'claim', to, info.relayer, quote, proof)

  const post = (body: string) => fetch(`${base}/relay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
  const bad = await post('{not json')
  check('A body that is not JSON is 400', bad.status === 400)
  check('A body that is JSON but not a request is 400', (await post('null')).status === 400 && (await post('[]')).status === 400 && (await post('{"chainId":56}')).status === 400)
  check('A body over the size limit is 413', (await post(JSON.stringify({ pad: 'x'.repeat(20_000) }))).status === 413)
  const moved = await post(JSON.stringify({ ...req, to: account.address }))
  check('A request with the recipient changed is 400', moved.status === 400, ((await moved.json()) as { error: string }).error)

  const hash = await client.send(req)
  const receipt = await publicClient.getTransactionReceipt({ hash })
  check('POST /relay sends the claim', receipt.status === 'success' && receipt.from.toLowerCase() === info.relayer.toLowerCase())
  const tokens = await publicClient.readContract({ address: round.token, abi: erc20Abi, functionName: 'balanceOf', args: [to] })
  check(
    'The new address holds its share and its coin',
    tokens === round.tokensPerTicket - quote.fee && (await publicClient.getBalance({ address: to })) === GIFT + round.backPerTicket,
  )
  const again = await post(JSON.stringify(req))
  check('The same request again is 400', again.status === 400, ((await again.json()) as { error: string }).error)

  // Two at once: the service sends one at a time, so both go through or the second is cleanly refused.
  const to2 = privateKeyToAccount(generatePrivateKey()).address
  const p2 = await sdk.proveSpend(
    mine[1]!.identity,
    tickets,
    { chainId: net.chainId, shoal: net.shoal, round: id, action: sdk.ACTION_CLAIM, to: to2, relayer: info.relayer, ...plain },
    ARTIFACTS,
  )
  const r2 = sdk.relayRequest(net.chainId, net.shoal, id, 'claim', to2, info.relayer, plain, p2)
  const both = await Promise.all([post(JSON.stringify(r2)), post(JSON.stringify(r2))])
  const codes = both.map((r) => r.status).sort()
  check('The same request twice at once is sent once', codes[0] === 200 && codes[1] === 400, codes.join(','))

  // ---- the round's buy, made by a relayer through a private endpoint
  {
    // Stands in for a private transaction endpoint: notes what it is handed and passes it to the chain.
    const handed: string[] = []
    const endpoint = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        handed.push((JSON.parse(text) as { method: string }).method)
        void fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text })
          .then((r) => r.text())
          .then((t) => res.writeHead(200, { 'content-type': 'application/json' }).end(t))
      })
    })
    await new Promise<void>((ok) => endpoint.listen(8797, ok))
    // Private buys come from a key of their own.
    const runKey = generatePrivateKey()
    await createTestClient({ mode: 'anvil', transport: http(RPC) }).setBalance({ address: privateKeyToAccount(runKey).address, value: 10n ** 18n })
    const noKey = await startRelayer(
      {
        rpcUrl: RPC,
        shoal: net.shoal,
        registry: net.registry,
        key: net.demo.relayerKey,
        feeBps: 100,
        gift: GIFT,
        origin: '*',
        perMinute: 30,
        runBuys: true,
        privateRpcUrl: 'http://127.0.0.1:8797',
      },
      8795,
    ).then(
      (r) => (r.server.close(), null),
      (e: Error) => e.message,
    )
    check('A relayer will not send private buys from the key that sends claims', noKey !== null && /RUN_KEY/.test(noKey))
    const plain = await startRelayer(
      {
        rpcUrl: RPC,
        shoal: net.shoal,
        registry: net.registry,
        key: net.demo.relayerKey,
        feeBps: 100,
        gift: GIFT,
        origin: '*',
        perMinute: 30,
        runBuys: true,
        privateRpcUrl: 'http://127.0.0.1:8797',
        runKey,
        buysPerHour: 1,
      },
      8796,
    )
    try {
      const runner = new sdk.RelayerClient('http://127.0.0.1:8796')
      const told = await runner.info()
      check('A relayer says whether it makes buys, and privately', told.runsBuys === true && told.privateBuys === true && got.runsBuys === false)
      check('A relayer that does not make buys has no such door', (await fetch(`${base}/run`, { method: 'POST', body: '{"round":"3"}' })).status === 404)
      check('It says which address its buys come from', told.runner?.toLowerCase() === privateKeyToAccount(runKey).address.toLowerCase())
      const refused = await runner.run(1n).then(
        () => null,
        (e: Error) => e.message,
      )
      check('A round that is not waiting for its buy is refused', refused !== null && /not waiting/.test(refused), refused ?? 'accepted')
      check('Round 3 is waiting for its buy', (await sdk.readRound(publicClient, net.shoal, 3n)).state === 'Ready')
      const notMine = await runner.run(3n).then(
        () => null,
        (e: Error) => e.message,
      )
      check('A round that did not name this relayer as its runner is refused', notMine !== null && /runner/.test(notMine), notMine ?? 'accepted')

      // A round that hands its buy to this relayer.
      const test = createTestClient({ mode: 'anvil', transport: http(RPC) })
      const w = (k: Hex) =>
        createWalletClient({
          account: privateKeyToAccount(k),
          chain: { id: net.chainId, name: 'local', nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } },
          transport: http(RPC),
        })
      const first = await sdk.readRound(publicClient, net.shoal, 1n)
      const t0 = (await publicClient.getBlock()).timestamp
      const made = await sdk.createRound(
        { publicClient, wallet: w(net.demo.wallets[0]!), shoal: net.shoal },
        {
          token: first.token,
          ticketSize: first.ticketSize,
          minTokensPerTicket: 1n,
          minTickets: 2,
          maxTickets: 20,
          commitEnd: t0 + 60n,
          executeEnd: t0 + 60n + 3600n,
          runner: told.runner!,
        },
      )
      const rid = made.id
      // And one whose price limit nothing can meet.
      const hopeless = (
        await sdk.createRound(
          { publicClient, wallet: w(net.demo.wallets[0]!), shoal: net.shoal },
          {
            token: first.token,
            ticketSize: first.ticketSize,
            minTokensPerTicket: 10n ** 40n,
            minTickets: 2,
            maxTickets: 20,
            commitEnd: t0 + 60n,
            executeEnd: t0 + 60n + 3600n,
            runner: told.runner!,
          },
        )
      ).id
      {
        const k = net.demo.wallets[0]!
        const v = sdk.vaultFromSignature(await privateKeyToAccount(k).signMessage({ message: sdk.vaultMessage(net.chainId, net.shoal) }), net.chainId, net.shoal)
        await sdk.buyTickets({ publicClient, wallet: w(k), shoal: net.shoal }, hopeless, sdk.nextCommitments(v, hopeless, [], 2), first.ticketSize)
      }
      for (const k of [net.demo.wallets[0]!, net.demo.wallets[2]!]) {
        const a = privateKeyToAccount(k)
        const v = sdk.vaultFromSignature(await a.signMessage({ message: sdk.vaultMessage(net.chainId, net.shoal) }), net.chainId, net.shoal)
        await sdk.buyTickets(
          { publicClient, wallet: w(k), shoal: net.shoal },
          rid,
          sdk.nextCommitments(v, rid, await sdk.readTickets(publicClient, net.shoal, rid), 1),
          first.ticketSize,
        )
      }
      await test.increaseTime({ seconds: 61 })
      await test.mine({ blocks: 1 })
      const mineNow = await sdk.readRound(publicClient, net.shoal, rid)
      check('The new round names the relayer as its runner and waits for its buy', mineNow.state === 'Ready' && mineNow.runner?.toLowerCase() === told.runner!.toLowerCase())
      const stranger = await sdk.execute({ publicClient, wallet: w(net.demo.wallets[2]!), shoal: net.shoal }, rid).then(
        () => null,
        (e: Error) => e.message,
      )
      check('Nobody else can make that buy in its first five minutes', stranger !== null && /RunnerOnly/.test(stranger), (stranger ?? 'went through').split('\n')[0]!.slice(0, 80))
      // Asking for a buy that cannot be made sends nothing and uses up nothing:
      // this relayer makes one buy an hour, and the round's own buy still goes through.
      const cannot = await runner.run(hopeless).then(
        () => null,
        (e: Error) => e.message,
      )
      check('A buy the chain would refuse is not sent', cannot !== null && /cannot be made/.test(cannot) && handed.length === 0, cannot ?? 'accepted')
      const hash = await runner.run(rid)
      const after = await sdk.readRound(publicClient, net.shoal, rid)
      check('The relayer makes the buy', after.state === 'Bought' && after.tokensPerTicket > 0n, hash)
      const tx = await publicClient.getTransaction({ hash })
      check("The buy was sent from the relayer's key for buys", tx.from.toLowerCase() === told.runner!.toLowerCase())
      check('It was handed to the private endpoint, once, and nothing else was', handed.length === 1 && handed[0] === 'eth_sendRawTransaction', handed.join(','))
      const before = handed.length
      const again = await Promise.all(
        [rid.toString(), `0${rid}`, `00${rid}`].map((round) => fetch('http://127.0.0.1:8796/run', { method: 'POST', body: JSON.stringify({ round }) }).then((r) => r.status)),
      )
      check('The same buy cannot be asked for again, however the round is spelt', again.every((c) => c === 429) && handed.length === before, again.join(','))

      // ---- a claim held by the relayer and sent at a moment of its choosing
      check(
        'A relayer that does not hold requests says so',
        (
          await client.sendLater(req, 5).then(
            () => 'held',
            (e: Error) => e.message,
          )
        ).includes('does not hold'),
      )
      const holder = await startRelayer(
        {
          rpcUrl: RPC,
          shoal: net.shoal,
          registry: net.registry,
          key: net.demo.relayerKey,
          feeBps: 100,
          gift: GIFT,
          origin: '*',
          perMinute: 60,
          maxDelay: 20,
          gasPrice: 50_000_000n,
        },
        8794,
      )
      try {
        const later = new sdk.RelayerClient('http://127.0.0.1:8794')
        check('It says how long it will hold a request', (await later.info()).maxDelay === 20)
        const k = net.demo.wallets[0]!
        const v = sdk.vaultFromSignature(await privateKeyToAccount(k).signMessage({ message: sdk.vaultMessage(net.chainId, net.shoal) }), net.chainId, net.shoal)
        const all = await sdk.readTickets(publicClient, net.shoal, rid)
        const ticket = sdk.findTickets(v, rid, all)[0]!
        const q = await later.quote(rid, 'claim', false)
        const dest = privateKeyToAccount(generatePrivateKey()).address
        const pr = await sdk.proveSpend(
          ticket.identity,
          all,
          { chainId: net.chainId, shoal: net.shoal, round: rid, action: sdk.ACTION_CLAIM, to: dest, relayer: info.relayer, ...q },
          ARTIFACTS,
        )
        const heldReq = sdk.relayRequest(net.chainId, net.shoal, rid, 'claim', dest, info.relayer, q, pr)
        const tooLong = await later.sendLater(heldReq, 21).then(
          () => 'held',
          (e: Error) => e.message,
        )
        check('It will not hold a request longer than it says', /up to 20 seconds/.test(tooLong), tooLong)
        const hopeless2 = await later.sendLater({ ...heldReq, to: account.address }, 5).then(
          () => 'held',
          (e: Error) => e.message,
        )
        check('A request the contract would refuse is not held', hopeless2 !== 'held', hopeless2)
        const asked = Date.now()
        const h = await later.sendLater(heldReq, 6)
        const first = await later.held(h.id)
        check(
          'A good request is held, not sent',
          first.state === 'waiting' && (await publicClient.readContract({ address: after.token, abi: erc20Abi, functionName: 'balanceOf', args: [dest] })) === 0n,
        )
        check('Nobody else can ask what became of it', (await fetch('http://127.0.0.1:8794/held?id=00')).status === 404)
        let last = first
        while (last.state === 'waiting' && Date.now() - asked < 30_000) {
          await new Promise((r) => setTimeout(r, 500))
          last = await later.held(h.id)
        }
        const took = (Date.now() - asked) / 1000
        const paid = await publicClient.readContract({ address: after.token, abi: erc20Abi, functionName: 'balanceOf', args: [dest] })
        check(
          'It is sent at a later moment within the time named, and pays the address',
          last.state === 'sent' && took >= 4 && took <= 12 && paid === after.tokensPerTicket - q.fee,
          `${took.toFixed(1)} s`,
        )
      } finally {
        holder.server.close()
      }
    } finally {
      plain.server.close()
      endpoint.close()
    }
  }

  let limited = 0
  for (let i = 0; i < 40; i++) if ((await post('{}')).status === 429) limited++
  check('Too many requests from one address are turned away', limited > 0 && limited < 40, `${limited} of 40`)
  check('/info still answers while limited', (await fetch(`${base}/info`)).status === 200)
} finally {
  server.close()
}
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
