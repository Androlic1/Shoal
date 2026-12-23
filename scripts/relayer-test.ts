// The relayer as a service, over HTTP, against a local copy of BNB Chain that
// scripts/local.ts has set up (round 1 is bought; demo wallet 1 holds tickets).
//   RPC=http://127.0.0.1:8547 npx tsx scripts/relayer-test.ts
import { readFileSync } from 'node:fs'
import { createPublicClient, erc20Abi, http, type Address, type Hex } from 'viem'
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
    tokens === round.tokensPerTicket - quote.fee && (await publicClient.getBalance({ address: to })) === GIFT + round.nativeBackPerTicket,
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

  let limited = 0
  for (let i = 0; i < 40; i++) if ((await post('{}')).status === 429) limited++
  check('Too many requests from one address are turned away', limited > 0 && limited < 40, `${limited} of 40`)
  check('/info still answers while limited', (await fetch(`${base}/info`)).status === 200)
} finally {
  server.close()
}
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
