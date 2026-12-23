// The Shoal relayer: sends claims and refunds for ticket holders whose fresh
// address has no coin for gas, and is paid the fee the proof names.
//
//   RPC_URL=...  SHOAL=0x...  RELAYER_KEY=0x...  [FEE_BPS=100] [PORT=8787] [ORIGIN=*]  npx tsx relayer/server.ts
//
// It never learns which ticket a request spends, and cannot change where the
// money goes. It does see the address of whoever connects to it; see README.
import http from 'node:http'
import { createPublicClient, createWalletClient, http as transport, isAddress, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { relay, RelayRefused, type RelayInfo, type RelayRequest } from '../sdk/src/relay.js'

export type RelayerOptions = {
  rpcUrl: string
  shoal: Address
  key: Hex
  feeBps: number
  origin: string
  /// Requests one address may make per minute.
  perMinute: number
}

const MAX_BODY = 16_384

export async function startRelayer(o: RelayerOptions, port: number): Promise<{ server: http.Server; info: RelayInfo }> {
  const account = privateKeyToAccount(o.key)
  const publicClient = createPublicClient({ transport: transport(o.rpcUrl) })
  const chainId = await publicClient.getChainId()
  const chain = { id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: { default: { http: [o.rpcUrl] } } }
  const wallet = createWalletClient({ account, chain, transport: transport(o.rpcUrl) })
  const info: RelayInfo = { chainId, shoal: o.shoal, relayer: account.address, feeBps: o.feeBps }
  const ctx = { publicClient: createPublicClient({ chain, transport: transport(o.rpcUrl) }), wallet, shoal: o.shoal, chainId, feeBps: o.feeBps }

  // One transaction at a time, so that nonces never collide.
  let queue: Promise<unknown> = Promise.resolve()
  const inOrder = <T>(job: () => Promise<T>): Promise<T> => {
    const next = queue.then(job, job)
    queue = next.catch(() => undefined)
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
    const path = (req.url ?? '/').split('?')[0]
    if (req.method === 'OPTIONS') return reply(204, {})
    if (req.method === 'GET' && path === '/info') return reply(200, info)
    if (req.method !== 'POST' || path !== '/relay') return reply(404, { error: 'Not found.' })
    if (!allowed(req.socket.remoteAddress ?? 'unknown')) return reply(429, { error: 'Too many requests. Try again in a minute.' })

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
  const key = need('RELAYER_KEY')
  if (!isAddress(shoal)) {
    console.error('SHOAL is not an address.')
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
  const port = Number(process.env.PORT ?? 8787)
  const { info } = await startRelayer(
    { rpcUrl: need('RPC_URL'), shoal, key: key as Hex, feeBps, origin: process.env.ORIGIN ?? '*', perMinute: Number(process.env.PER_MINUTE ?? 20) },
    port,
  )
  console.log(`Shoal relayer ${info.relayer} on chain ${info.chainId}, fee ${info.feeBps / 100}%, port ${port}`)
}
