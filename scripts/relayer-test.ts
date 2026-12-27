// The relayer as a service, over HTTP, against a local copy of BNB Chain that
// scripts/local.ts has set up (round 1 is bought; demo wallet 1 holds tickets).
//   RPC=http://127.0.0.1:8547 npx tsx scripts/relayer-test.ts
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createPublicClient, createTestClient, createWalletClient, erc20Abi, http, parseAbi, type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { startRelayer } from '../relayer/server.js'
import * as sdk from '../sdk/src/index.js'

const RPC = process.env.RPC ?? 'http://127.0.0.1:8547'
const net = JSON.parse(readFileSync(new URL('../web/src/deployments/local.generated.json', import.meta.url), 'utf8')) as {
  chainId: number
  shoal: Address
  rosters: Address
  registry: Address
  tokens: { address: Address }[]
  demo: { relayerKey: Hex; wallets: Hex[] }
  sealed: { presetId: string; maxSupply: string; saleAmount: string; raiseAmount: string; signerKey: Hex }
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
    'GET /quote refuses a round that does not exist, and a refund, which it does not send',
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
  const asRefund = await post(JSON.stringify({ ...req, action: 'refund' }))
  check('A refund is 400: the relayer sends claims only', asRefund.status === 400 && /claims only/.test(((await asRefund.json()) as { error: string }).error))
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

        // ---- a round that keeps its shares back: nothing is sent before its claims open
        {
          const t1 = (await publicClient.getBlock()).timestamp
          const DELAY = 30
          const slow = (
            await sdk.createRound(
              { publicClient, wallet: w(k), shoal: net.shoal },
              {
                token: after.token,
                ticketSize: after.ticketSize,
                minTokensPerTicket: 1n,
                minTickets: 2,
                maxTickets: 20,
                commitEnd: t1 + 60n,
                executeEnd: t1 + 60n + 3600n,
                claimDelay: DELAY,
              },
            )
          ).id
          await sdk.buyTickets({ publicClient, wallet: w(k), shoal: net.shoal }, slow, sdk.nextCommitments(v, slow, [], 2), after.ticketSize)
          await test.increaseTime({ seconds: 61 })
          await test.mine({ blocks: 1 })
          await sdk.execute({ publicClient, wallet: w(k), shoal: net.shoal }, slow)
          const sr = await sdk.readRound(publicClient, net.shoal, slow)
          const openAt = sr.claimsOpenAt
          check('A round opened with a claim delay says when its claims open', sr.claimDelay === DELAY && openAt === sr.boughtAt + BigInt(DELAY))
          const sq = await later.quote(slow, 'claim', false)
          check('GET /quote says when claims open', sq.opensAt === Number(openAt), `${sq.opensAt}`)
          check('GET /quote says nothing of the kind for a round without a delay', q.opensAt === undefined)
          const sAll = await sdk.readTickets(publicClient, net.shoal, slow)
          const sMine = sdk.findTickets(v, slow, sAll)
          const sDest = privateKeyToAccount(generatePrivateKey()).address
          const sProof = await sdk.proveSpend(
            sMine[0]!.identity,
            sAll,
            { chainId: net.chainId, shoal: net.shoal, round: slow, action: sdk.ACTION_CLAIM, to: sDest, relayer: info.relayer, fee: sq.fee, gift: sq.gift },
            ARTIFACTS,
          )
          const sReq = sdk.relayRequest(net.chainId, net.shoal, slow, 'claim', sDest, info.relayer, sq, sProof)
          const early = await later.send(sReq).then(
            () => 'sent',
            (e: Error) => e.message,
          )
          check('A claim to be sent at once is refused before claims open, with the time', /^These claims open at \d{4}-/.test(early), early)
          const wrong = await later.sendLater({ ...sReq, to: account.address }, 5).then(
            () => 'held',
            (e: Error) => e.message,
          )
          check('A request the proof does not sign is not held, even before claims open', /does not sign/.test(wrong), wrong)
          const handed = Date.now()
          const left = Number(openAt - (await publicClient.getBlock()).timestamp)
          const sh = await later.sendLater(sReq, 5)
          check(
            'A claim handed over to be held is kept, and its time is after claims open',
            sh.by >= Math.floor(handed / 1000) + left,
            `${sh.by - Math.floor(handed / 1000)} s from now, claims open in ${left} s`,
          )
          let state = await later.held(sh.id)
          check('It is not sent while claims are shut', state.state === 'waiting' && left > 5)
          while (state.state === 'waiting' && Date.now() - handed < 90_000) {
            await new Promise((r) => setTimeout(r, 500))
            state = await later.held(sh.id)
          }
          const sentAt = state.hash ? (await publicClient.getBlock({ blockNumber: (await publicClient.getTransactionReceipt({ hash: state.hash })).blockNumber })).timestamp : 0n
          const got = await publicClient.readContract({ address: after.token, abi: erc20Abi, functionName: 'balanceOf', args: [sDest] })
          check(
            'It is sent once claims are open, never before, and pays the address',
            state.state === 'sent' && sentAt >= openAt && got === sr.tokensPerTicket - sq.fee,
            `${state.state}${state.error ? `: ${state.error}` : ''}, ${sentAt - openAt} s after claims opened`,
          )
          const again = await later.send(sReq).then(
            () => 'sent',
            (e: Error) => e.message,
          )
          check('After that the same claim is refused as spent', /TicketAlreadySpent/.test(again), again)
        }

        // ---- a round that pays its shares in parts: each part is quoted, held and sent on its own
        {
          const t2 = (await publicClient.getBlock()).timestamp
          const GAP = 25
          const parted = (
            await sdk.createRound(
              { publicClient, wallet: w(k), shoal: net.shoal },
              {
                token: after.token,
                ticketSize: after.ticketSize,
                minTokensPerTicket: 1n,
                minTickets: 2,
                maxTickets: 20,
                commitEnd: t2 + 60n,
                executeEnd: t2 + 60n + 3600n,
                parts: 3,
                partInterval: GAP,
              },
            )
          ).id
          await sdk.buyTickets({ publicClient, wallet: w(k), shoal: net.shoal }, parted, sdk.nextCommitments(v, parted, [], 2), after.ticketSize)
          await test.increaseTime({ seconds: 61 })
          await test.mine({ blocks: 1 })
          await sdk.execute({ publicClient, wallet: w(k), shoal: net.shoal }, parted)
          const pr = await sdk.readRound(publicClient, net.shoal, parted)
          const pAll = await sdk.readTickets(publicClient, net.shoal, parted)
          const pMine = sdk.findTickets(v, parted, pAll)
          const quotes = await Promise.all([0, 1, 2].map((part) => later.quote(parted, 'claim', false, part)))
          check(
            'GET /quote prices each part against that part, and names when a later part opens',
            quotes.every((x, part) => x.fee >= sdk.relayFee(info.feeBps, sdk.partShare(pr, part).tokens) && x.fee <= sdk.maxFee(pr, part)) &&
              quotes[0]!.opensAt === undefined &&
              quotes[1]!.opensAt === Number(sdk.partOpensAt(pr, 1)) &&
              quotes[2]!.opensAt === Number(sdk.partOpensAt(pr, 2)),
          )
          const none = await fetch(`${base}/quote?round=${parted}&action=claim&gift=0&part=3`)
          check('GET /quote refuses a part the round does not have', none.status === 400 && /no such part/.test(((await none.json()) as { error: string }).error))
          const bad = await fetch(`${base}/quote?round=${parted}&action=claim&gift=0&part=x`)
          check('And a part that is not a number', bad.status === 400)
          const dests = [0, 1, 2].map(() => privateKeyToAccount(generatePrivateKey()).address)
          const reqs = await Promise.all(
            [0, 1, 2].map(async (part) =>
              sdk.relayRequest(
                net.chainId,
                net.shoal,
                parted,
                'claim',
                dests[part]!,
                info.relayer,
                quotes[part]!,
                await sdk.proveSpend(
                  pMine[0]!.identity,
                  pAll,
                  {
                    chainId: net.chainId,
                    shoal: net.shoal,
                    round: parted,
                    action: sdk.ACTION_CLAIM,
                    part,
                    to: dests[part]!,
                    relayer: info.relayer,
                    fee: quotes[part]!.fee,
                    gift: quotes[part]!.gift,
                  },
                  ARTIFACTS,
                ),
                part,
              ),
            ),
          )
          const tooEarly = await later.send(reqs[2]!).then(
            () => 'sent',
            (e: Error) => e.message,
          )
          check('A later part to be sent at once is refused before its time', /^These claims open at \d{4}-/.test(tooEarly), tooEarly)
          const relabelled = await later.send({ ...reqs[0]!, part: 1 }).then(
            () => 'sent',
            (e: Error) => e.message,
          )
          check('A proof for one part offered as another is refused', /another part|open at/.test(relabelled), relabelled)
          const handedAt = Date.now()
          const helds = []
          for (const r of reqs) helds.push(await later.sendLater(r, 3))
          check(
            'All three parts are handed over at once, and each is to be sent after its own time',
            helds[0]!.by < helds[1]!.by && helds[1]!.by < helds[2]!.by && helds[2]!.by - helds[0]!.by >= GAP,
            helds.map((h) => `${h.by - Math.floor(handedAt / 1000)} s`).join(', '),
          )
          let states = await Promise.all(helds.map((h) => later.held(h.id)))
          while (states.some((x) => x.state === 'waiting') && Date.now() - handedAt < 120_000) {
            await new Promise((r) => setTimeout(r, 500))
            states = await Promise.all(helds.map((h) => later.held(h.id)))
          }
          const times = await Promise.all(
            states.map(async (x) =>
              x.hash ? (await publicClient.getBlock({ blockNumber: (await publicClient.getTransactionReceipt({ hash: x.hash })).blockNumber })).timestamp : 0n,
            ),
          )
          const landed = await Promise.all(dests.map((d) => publicClient.readContract({ address: after.token, abi: erc20Abi, functionName: 'balanceOf', args: [d] })))
          check(
            'Each part is sent once its time has come, never before, to its own address',
            states.every((x) => x.state === 'sent') &&
              times.every((at, part) => at >= sdk.partOpensAt(pr, part)) &&
              landed.every((got, part) => got === sdk.partShare(pr, part).tokens - quotes[part]!.fee),
            states.map((x, part) => `${x.state}${x.error ? `: ${x.error}` : ''} ${times[part]! - sdk.partOpensAt(pr, part)} s after opening`).join('; '),
          )
          check(
            "The three addresses hold one ticket's whole share between them, less the fees",
            landed.reduce((x, y) => x + y, 0n) === pr.tokensPerTicket - quotes.reduce((x, y) => x + y.fee, 0n),
          )
        }

        // ---- a part that opens further ahead than a relayer holds a claim
        {
          const t3 = (await publicClient.getBlock()).timestamp
          const far = (
            await sdk.createRound(
              { publicClient, wallet: w(k), shoal: net.shoal },
              {
                token: after.token,
                ticketSize: after.ticketSize,
                minTokensPerTicket: 1n,
                minTickets: 2,
                maxTickets: 20,
                commitEnd: t3 + 60n,
                executeEnd: t3 + 60n + 3600n,
                parts: 2,
                partInterval: sdk.MAX_HOLD_AHEAD + 86_400,
              },
            )
          ).id
          await sdk.buyTickets({ publicClient, wallet: w(k), shoal: net.shoal }, far, sdk.nextCommitments(v, far, [], 2), after.ticketSize)
          await test.increaseTime({ seconds: 61 })
          await test.mine({ blocks: 1 })
          await sdk.execute({ publicClient, wallet: w(k), shoal: net.shoal }, far)
          const fAll = await sdk.readTickets(publicClient, net.shoal, far)
          const fq = await later.quote(far, 'claim', false, 1)
          const fDest = privateKeyToAccount(generatePrivateKey()).address
          const fProof = await sdk.proveSpend(
            sdk.findTickets(v, far, fAll)[0]!.identity,
            fAll,
            { chainId: net.chainId, shoal: net.shoal, round: far, action: sdk.ACTION_CLAIM, part: 1, to: fDest, relayer: info.relayer, fee: fq.fee, gift: fq.gift },
            ARTIFACTS,
          )
          const refusal = await later.sendLater(sdk.relayRequest(net.chainId, net.shoal, far, 'claim', fDest, info.relayer, fq, fProof, 1), 3).then(
            () => 'held',
            (e: Error) => e.message,
          )
          check('A claim for a part more than 35 days ahead is not held', /too far ahead/.test(refusal), refusal)
        }
      } finally {
        holder.server.close()
      }
    } finally {
      plain.server.close()
      endpoint.close()
    }
  }

  // ---- signing sealed launches: one kind of creation, on a test network, for the wallet that will send it
  {
    const ask = (at: string, body: unknown) => fetch(`${at}/launch-signature`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const why = async (r: Response) => ((await r.json()) as { error?: string }).error ?? ''
    const creator = privateKeyToAccount(generatePrivateKey())
    const good = { creator: creator.address, name: 'Reef', symbol: 'REEF', sealedFor: 86_400 }
    check('A relayer without a signing key says it signs no launches', (await client.info()).signsLaunches === false)
    {
      const r = await ask(base, good)
      check('And refuses to sign one', r.status === 400 && /not signed here/.test(await why(r)))
    }
    const signing = {
      presetId: BigInt(net.sealed.presetId),
      maxSupply: BigInt(net.sealed.maxSupply),
      saleAmount: BigInt(net.sealed.saleAmount),
      raiseAmount: BigInt(net.sealed.raiseAmount),
    }
    const common = { rpcUrl: RPC, shoal: net.shoal, registry: net.registry, key: net.demo.relayerKey, feeBps: 100, gift: GIFT, origin: '*', perMinute: 1000 }
    const start = (port: number, launch: Parameters<typeof startRelayer>[0]['launch']) => startRelayer({ ...common, launch }, port)
    const chainId = await publicClient.getChainId()
    const live = await sdk.readOpenFourToken(publicClient, net.registry, net.tokens[0]!.address)
    const strict = await start(8811, { key: net.sealed.signerKey, signing })
    const stranger = await start(8812, { key: generatePrivateKey(), signing, localCopy: true })
    const otherPreset = await start(8813, { key: net.sealed.signerKey, signing: { ...signing, presetId: live.presetId }, localCopy: true })
    const signerHere = await start(8814, { key: net.sealed.signerKey, signing, localCopy: true, perAddress: 100, perHour: 100 })
    const fewEach = await start(8815, { key: net.sealed.signerKey, signing, localCopy: true, perAddress: 2, perHour: 100 })
    const fewInAll = await start(8816, { key: net.sealed.signerKey, signing, localCopy: true, perAddress: 100, perHour: 2 })
    try {
      if (!sdk.TEST_CHAINS.includes(chainId)) {
        const r = await ask('http://127.0.0.1:8811', good)
        check(
          'On a chain that is not a test network no launch is signed, and /info says so',
          r.status === 400 && /test network only/.test(await why(r)) && (await new sdk.RelayerClient('http://127.0.0.1:8811').info()).signsLaunches === false,
        )
      }
      {
        const r = await ask('http://127.0.0.1:8812', good)
        check(
          "A key that is not the Core's signer signs nothing, and /info says so",
          r.status === 400 && /does not take this signer/.test(await why(r)) && (await new sdk.RelayerClient('http://127.0.0.1:8812').info()).signsLaunches === false,
        )
      }
      {
        const r = await ask('http://127.0.0.1:8813', good)
        const said = await why(r)
        check('A preset whose trade module is not the sealed-opening module of this Shoal is refused', r.status === 400 && /not the sealed-opening module/.test(said), said)
      }
      const at = 'http://127.0.0.1:8814'
      const signerClient = new sdk.RelayerClient(at)
      check('A relayer with the key the Core takes says it signs launches', (await signerClient.info()).signsLaunches === true)
      const refusals: [string, unknown, RegExp][] = [
        ['a creator that is not an address', { ...good, creator: '0x1234' }, /creator/],
        ['the zero address as creator', { ...good, creator: '0x0000000000000000000000000000000000000000' }, /creator/],
        ['a name that is too long', { ...good, name: 'x'.repeat(33) }, /name/],
        ['a name with a line break', { ...good, name: 'Reef\nReef' }, /name/],
        ['an empty name', { ...good, name: '' }, /name/],
        ['a symbol that is not capital letters and digits', { ...good, symbol: 'reef!' }, /symbol/],
        ['a symbol that is too long', { ...good, symbol: 'ABCDEFGHIJK' }, /symbol/],
        ["a sealed time past the module's limit", { ...good, sealedFor: sdk.MAX_SEALED_TIME + 1 }, /sealed time/],
        ['a sealed time too short for a round', { ...good, sealedFor: 60 }, /sealed time/],
        ['a sealed time that is not a whole number', { ...good, sealedFor: 3600.5 }, /sealed time/],
        ["creation arguments of the sender's own", { ...good, createArgs: '0x1234' }, /nothing else/],
        ["a preset of the sender's choosing", { ...good, presetId: '1' }, /nothing else/],
        ['a roster named by anything but its number', { ...good, roster: '1' }, /roster/],
        ['a roster below zero', { ...good, roster: -1 }, /roster/],
        ["a Rosters contract of the sender's choosing", { ...good, roster: 1, rosters: net.shoal }, /nothing else/],
        ['a roster that does not exist', { ...good, roster: 987_654 }, /no roster 987654/],
        ['a body that is not a request', [good], /must name/],
      ]
      for (const [what, body, reason] of refusals) {
        const r = await ask(at, body)
        const said = await why(r)
        check(`It does not sign for ${what}`, r.status === 400 && reason.test(said), said)
      }
      const signed = await signerClient.launchSignature(good)
      const terms = await sdk.readCreationTerms(publicClient, net.registry, signing.presetId)
      check(
        'A good request is signed: this preset and these amounts, with the creator as opener, valid for a quarter of an hour',
        sdk.isLaunchAskedFor(signed, terms.wrappedNative, signing, good) &&
          signed.signer === privateKeyToAccount(net.sealed.signerKey).address &&
          signed.validUntil - Number((await publicClient.getBlock()).timestamp) <= sdk.LAUNCH_VALID_FOR,
      )
      check(
        'What it signed is not the creation of another name, creator or sealed time',
        !sdk.isLaunchAskedFor(signed, terms.wrappedNative, signing, { ...good, name: 'Reef 2' }) &&
          !sdk.isLaunchAskedFor(signed, terms.wrappedNative, signing, { ...good, creator: info.relayer }) &&
          !sdk.isLaunchAskedFor(signed, terms.wrappedNative, signing, { ...good, sealedFor: 3600 }),
      )
      {
        const raw = await (await ask(at, { ...good, symbol: 'REEF2' })).text()
        const key = net.sealed.signerKey.slice(2).toLowerCase()
        check('Neither the answer nor /info carries the key', !raw.toLowerCase().includes(key) && !(await (await fetch(`${at}/info`)).text()).toLowerCase().includes(key))
      }
      const createAbi = parseAbi([
        'function createToken(bytes createArgs, bytes signature) payable returns (address)',
        'function buyByBudget(address token, uint256 maxPayAmount, uint256 minAmountOut, uint256 options, bytes proof) payable',
      ])
      const wrong = await publicClient
        .simulateContract({ address: terms.core, abi: createAbi, functionName: 'createToken', args: [signed.createArgs, signed.signature], account: info.relayer })
        .then(
          () => false,
          () => true,
        )
      check('The signature serves the creator only: the Core refuses it from another wallet', wrong)
      const testClient = createTestClient({ mode: 'anvil', transport: http(RPC) })
      await testClient.setBalance({ address: creator.address, value: 10n ** 17n })
      const chain = { id: chainId, name: 'local', nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } }
      const wallet = createWalletClient({ account: creator, chain, transport: http(RPC) })
      const made = await sdk.sendCreation({ publicClient, wallet }, terms.core, signed.createArgs, signed.signature)
      const launch = await sdk.readLaunch(publicClient, net.registry, net.shoal, made.token)
      check(
        "A wallet that is not the Core's signer creates the sealed token with it, and is its opener",
        creator.address !== terms.signer && launch !== null && launch.sealed.opener === creator.address && !launch.sealed.opened,
      )
      const bought = await publicClient
        .simulateContract({
          address: terms.core,
          abi: createAbi,
          functionName: 'buyByBudget',
          args: [made.token, 10n ** 15n, 0n, 0n, '0x'],
          value: 10n ** 15n,
          account: creator.address,
        })
        .then(
          () => true,
          () => false,
        )
      check('The new token cannot be bought directly, not even by its creator', !bought)
      const again = await sdk.sendCreation({ publicClient, wallet }, terms.core, signed.createArgs, signed.signature).then(
        () => 'created',
        () => 'refused',
      )
      check('One signature makes one token', again === 'refused')
      // ---- a launch bound to a roster: the request names it by its number, and the signature covers it
      {
        const keeper = privateKeyToAccount(generatePrivateKey())
        await testClient.setBalance({ address: keeper.address, value: 10n ** 17n })
        const kept = { publicClient, wallet: createWalletClient({ account: keeper, chain, transport: http(RPC) }), rosters: net.rosters }
        const roster = Number((await sdk.createRoster(kept, 'Signed for')).id)
        const mine = Number((await sdk.createRoster({ publicClient, wallet, rosters: net.rosters }, "The creator's own")).id)
        const own = await ask(at, { ...good, symbol: 'OWN', roster: mine })
        const ownSaid = await why(own)
        check('It does not sign a launch bound to a roster its creator keeps', own.status === 400 && /keeps this roster/.test(ownSaid), ownSaid)
        const asked = { ...good, symbol: 'REEFR', roster }
        const bound = await signerClient.launchSignature(asked)
        check(
          'A request that names a roster is signed with it, and with no other',
          sdk.isLaunchAskedFor(bound, terms.wrappedNative, signing, asked) &&
            !sdk.isLaunchAskedFor(bound, terms.wrappedNative, signing, { ...asked, roster: mine }) &&
            !sdk.isLaunchAskedFor(bound, terms.wrappedNative, signing, { ...good, symbol: 'REEFR' }) &&
            !sdk.isLaunchAskedFor(signed, terms.wrappedNative, signing, { ...good, roster }),
        )
        const madeBound = await sdk.sendCreation({ publicClient, wallet }, terms.core, bound.createArgs, bound.signature)
        const sealed = await sdk.readSealedLaunch(publicClient, net.registry, madeBound.token, net.shoal)
        check(
          'The token created with it is bound to that roster, and the one created without is bound to none',
          sealed !== null && sealed.roster === BigInt(roster) && sealed.rosters?.toLowerCase() === net.rosters.toLowerCase() && launch !== null && launch.sealed.roster === 0n,
        )
        // Asked for with roster 0, as an earlier page or script would ask without the word: the same creation as with none.
        const none = await ask(at, { ...good, symbol: 'REEFN', roster: 0 })
        const noneBody = (await none.json()) as sdk.SignedLaunch
        check('Roster 0 is no roster', none.status === 200 && sdk.isLaunchAskedFor(noneBody, terms.wrappedNative, signing, { ...good, symbol: 'REEFN' }))
      }
      {
        const each = 'http://127.0.0.1:8815'
        const first = [(await ask(each, good)).status, (await ask(each, { ...good, symbol: 'B' })).status]
        const third = await ask(each, { ...good, symbol: 'C' })
        check(
          'One address gets so many signatures an hour and then waits',
          first.every((x) => x === 200) && third.status === 429 && /this address/.test(await why(third)),
          `${first} ${third.status}`,
        )
        const refusedFree = await ask(each, { ...good, name: '' })
        check('A request that is wrong is still told what is wrong', refusedFree.status === 400)
      }
      {
        const all = 'http://127.0.0.1:8816'
        const first = [(await ask(all, good)).status, (await ask(all, { ...good, symbol: 'B' })).status]
        const third = await ask(all, { ...good, symbol: 'C' })
        check(
          'The signer signs so many launches an hour in all',
          first.every((x) => x === 200) && third.status === 429 && /for this hour/.test(await why(third)),
          `${first} ${third.status}`,
        )
      }
    } finally {
      for (const x of [strict, stranger, otherPreset, signerHere, fewEach, fewInAll]) x.server.close()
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
