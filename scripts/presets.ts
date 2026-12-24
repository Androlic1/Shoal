// Which kinds of OpenFour launch a Shoal round can buy and pay out, tried
// against a local copy of BNB Chain with the live OpenFour.
//
// For every preset on the official Registry it takes a live token of that
// preset (from the Core's recent trades), and runs a whole round with it:
// two wallets take tickets, the round buys once through the Core, one ticket
// is claimed to a new address with a real proof, what arrived is compared
// with what the contract says a ticket got, and the round is audited.
//
//   anvil --fork-url <bsc rpc>            (scripts/presets.sh starts it)
//   RPC=http://127.0.0.1:8548 LOGS_RPC=<a node that serves eth_getLogs> npx tsx scripts/presets.ts
//   [SPAN=600000]   how many blocks back to look for live tokens (about 3 days)
//   [EXTRA=0x..,0x..] tokens to try first for their preset
//   [TOKENS=file]   keeps the tokens found, and reads them from there the next time
//   [OUT=docs/presets.json]
import fs from 'node:fs'
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  encodeAbiParameters,
  erc20Abi,
  formatUnits,
  http,
  keccak256,
  parseAbi,
  type WalletClient,
  parseEther,
  toHex,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { bsc } from 'viem/chains'
import * as sdk from '../sdk/src/index.js'
import { deployShoal } from './lib/deploy.js'

const RPC = process.env.RPC ?? 'http://127.0.0.1:8548'
const LOGS_RPC = process.env.LOGS_RPC ?? 'https://bsc.api.pocket.network'
const REGISTRY = (process.env.REGISTRY ?? '0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94') as Address
const SPAN = BigInt(process.env.SPAN ?? 600_000)
const ARTIFACTS = { base: new URL('../web/public/artifacts', import.meta.url).pathname }
const chain = { ...bsc, rpcUrls: { default: { http: [RPC] } } }
const publicClient = createPublicClient({ chain, transport: http(RPC) })
const test = createTestClient({ chain, transport: http(RPC), mode: 'anvil' })
const registryAbi = parseAbi([
  'struct Preset { uint256 id; string name; string description; string version; bool active; bool createEnabled; address validator; bytes32 tokenModuleId; bytes32 vaultModuleId; bytes32 curveModuleId; bytes32 tradeModuleId; bytes32 migrateModuleId; bytes32 tokenImplId; bytes32 customDataId; address author; }',
  'function getPresetIds() view returns (uint256[])',
  'function getPreset(uint256) view returns (Preset)',
  'function openFourCore() view returns (address)',
])

// --- live tokens of each preset, from the Core's logs
const forkBlock = await publicClient.getBlockNumber()
const core = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'openFourCore' })
const ids = await publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'getPresetIds' })
const presets = await Promise.all(ids.map((id) => publicClient.readContract({ address: REGISTRY, abi: registryAbi, functionName: 'getPreset', args: [id] })))
const known = new Set(ids.map(String))
const seen = new Map<string, Map<Address, number>>()
// The search takes minutes; TOKENS names a file that keeps what it found.
const kept = process.env.TOKENS
if (kept && fs.existsSync(kept)) {
  for (const [preset, of] of Object.entries(JSON.parse(fs.readFileSync(kept, 'utf8')) as Record<string, Record<Address, number>>))
    seen.set(preset, new Map(Object.entries(of) as [Address, number][]))
} else {
  const logs = createPublicClient({ transport: http(LOGS_RPC) })
  for (let to = forkBlock; to > forkBlock - SPAN; to -= 500n) {
    for (let attempt = 0; ; attempt++) {
      try {
        // Every Core event that names a token and a preset carries them as its first and third indexed values.
        for (const l of await logs.getLogs({ address: core, fromBlock: to - 499n, toBlock: to })) {
          if (l.topics.length < 4) continue
          const preset = BigInt(l.topics[3]!).toString()
          if (!known.has(preset)) continue
          const token = `0x${l.topics[1]!.slice(26)}` as Address
          const of = seen.get(preset) ?? new Map<Address, number>()
          of.set(token, (of.get(token) ?? 0) + 1)
          seen.set(preset, of)
        }
        break
      } catch (e) {
        if (attempt === 3) throw e
      }
    }
  }
}

if (kept && !fs.existsSync(kept)) fs.writeFileSync(kept, JSON.stringify(Object.fromEntries([...seen].map(([k, v]) => [k, Object.fromEntries(v)]))))

// Tokens named by hand are tried first for their preset.
for (const extra of (process.env.EXTRA ?? '').split(',').filter(Boolean) as Address[]) {
  const t = await sdk.readOpenFourToken(publicClient, REGISTRY, extra).catch(() => null)
  if (!t?.exists) continue
  const of = seen.get(t.presetId.toString()) ?? new Map<Address, number>()
  of.set(extra, Number.MAX_SAFE_INTEGER)
  seen.set(t.presetId.toString(), of)
}

const wallet = async () => {
  const account = privateKeyToAccount(generatePrivateKey())
  await test.setBalance({ address: account.address, value: parseEther('5') })
  return createWalletClient({ account, chain, transport: http(RPC) })
}
/// Gives an address a balance of a token on the local copy, by finding the storage slot its balances live in.
async function fund(asset: Address, who: Address, amount: bigint): Promise<boolean> {
  for (let slot = 0n; slot < 12n; slot++) {
    for (const key of [
      keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [who, slot])),
      keccak256(encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }], [slot, who])),
    ]) {
      const before = await publicClient.getStorageAt({ address: asset, slot: key })
      await test.setStorageAt({ address: asset, index: key, value: toHex(amount, { size: 32 }) })
      if ((await publicClient.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [who] })) === amount) return true
      await test.setStorageAt({ address: asset, index: key, value: (before ?? `0x${'00'.repeat(32)}`) as Hex })
    }
  }
  return false
}
/// Or takes it from an address that holds it, which a local copy allows.
async function take(asset: Address, from: Address, to: Address, amount: bigint): Promise<boolean> {
  if ((await publicClient.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [from] })) < amount) return false
  await test.impersonateAccount({ address: from })
  await test.setBalance({ address: from, value: parseEther('1') })
  try {
    const hash = await createWalletClient({ account: from, chain, transport: http(RPC) }).writeContract({
      address: asset,
      abi: erc20Abi,
      functionName: 'transfer',
      args: [to, amount],
    })
    await publicClient.waitForTransactionReceipt({ hash })
    return (await publicClient.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [to] })) >= amount
  } catch {
    return false
  } finally {
    await test.stopImpersonatingAccount({ address: from })
  }
}
/// Or buys it on OpenFour with BNB, as a person would, when the asset is itself an OpenFour token still on its curve.
/// Or buys it for coin on PancakeSwap, where an asset that has left its own curve is sold.
async function buyOnDex(asset: Address, buyer: WalletClient, amount: bigint): Promise<boolean> {
  const ROUTER = '0x10ED43C718714eb63d5aA57B78B54704E256024E' as Address
  const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c' as Address
  const who = buyer.account!.address
  try {
    const deadline = (await publicClient.getBlock()).timestamp + 600n
    for (const budget of [parseEther('0.01'), parseEther('0.1'), parseEther('1')]) {
      const hash = await buyer.writeContract({
        address: ROUTER,
        abi: parseAbi(['function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable']),
        functionName: 'swapExactETHForTokensSupportingFeeOnTransferTokens',
        args: [0n, [WBNB, asset], who, deadline],
        value: budget,
        chain,
        account: buyer.account!,
      })
      await publicClient.waitForTransactionReceipt({ hash })
      if ((await publicClient.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [who] })) >= amount) return true
    }
    return false
  } catch {
    return false
  }
}
async function buyOnOpenFour(asset: Address, buyer: WalletClient, amount: bigint): Promise<boolean> {
  try {
    const t = await sdk.readOpenFourToken(publicClient, REGISTRY, asset)
    if (!t.tradable || t.quote) return false
    const core = await publicClient.readContract({ address: REGISTRY, abi: parseAbi(['function openFourCore() view returns (address)']), functionName: 'openFourCore' })
    const who = buyer.account!.address
    for (const budget of [parseEther('0.02'), parseEther('0.2'), parseEther('2')]) {
      const hash = await buyer.writeContract({
        address: core,
        abi: parseAbi(['function buyByBudget(address token, uint256 budget, uint256 minOut, uint256 deadline, bytes proof) payable']),
        functionName: 'buyByBudget',
        args: [asset, budget, 0n, 0n, '0x'],
        value: budget,
        chain,
        account: buyer.account!,
      })
      await publicClient.waitForTransactionReceipt({ hash })
      if ((await publicClient.readContract({ address: asset, abi: erc20Abi, functionName: 'balanceOf', args: [who] })) >= amount) return true
    }
    return false
  } catch {
    return false
  }
}
const why = (e: unknown): string => {
  const m = (e as Error).message ?? String(e)
  const named = /reverted with the following (?:reason|signature):\s*\n?\s*(.+)/.exec(m) ?? /Error: (\w+\([^)]*\))/.exec(m)
  return (named ? named[1]! : m.split('\n')[0]!).slice(0, 120)
}

class NotTried extends Error {}
const deployer = await wallet()
const { shoal } = await deployShoal(publicClient, deployer, REGISTRY)
const chainId = await publicClient.getChainId()
type Row = { preset: string; name: string; token?: Address; symbol?: string; paidIn?: string; result: 'works' | 'does not work' | 'not tried'; detail: string }
const rows: Row[] = []

for (const p of presets) {
  const row: Row = { preset: p.id.toString(), name: p.name || '(no name)', result: 'not tried', detail: '' }
  rows.push(row)
  const candidates = [...(seen.get(row.preset) ?? new Map<Address, number>()).entries()].sort((a, b) => b[1] - a[1]).map(([a]) => a)
  if (candidates.length === 0) {
    row.detail = 'No token of this preset traded in the window.'
    continue
  }
  let token: Address | null = null
  let of: sdk.OpenFourToken | null = null
  for (const c of candidates) {
    const t = await sdk.readOpenFourToken(publicClient, REGISTRY, c).catch(() => null)
    if (!t?.tradable) continue
    // The busiest tradable token, unless a later one is priced in BNB: an asset of another
    // launch cannot always be given to a wallet on a local copy, and BNB always can.
    if (!token || !t.quote) {
      token = c
      of = t
    }
    if (!t.quote) break
  }
  if (!token || !of) {
    row.detail = `None of its ${candidates.length} recent tokens is still trading on the curve.`
    continue
  }
  row.token = token
  row.symbol = of.symbol
  let step = 'reading the token'
  try {
    const info = await sdk.readToken(publicClient, token)
    const quoteInfo = of.quote ? await sdk.readToken(publicClient, of.quote) : null
    row.paidIn = quoteInfo ? quoteInfo.symbol : 'BNB'
    // In another asset, a ticket is a small part of what the token's own vault holds of it.
    const vault = (await publicClient.readContract({ address: core, abi: sdk.coreAbi, functionName: 'tokens', args: [token] }))[10]
    const held = of.quote ? await publicClient.readContract({ address: of.quote, abi: erc20Abi, functionName: 'balanceOf', args: [vault] }) : 0n
    const size = quoteInfo ? (held > 0n ? held / 400n : 10n ** BigInt(quoteInfo.decimals)) : parseEther('0.01')
    if (size === 0n) throw new NotTried(`The token's vault holds too little ${row.paidIn} to size a ticket from.`)
    step = "asking OpenFour for a quote of the round's buy"
    const estimate = await sdk.estimateBuy(publicClient, REGISTRY, token, size * 3n, shoal)
    if (estimate === null) {
      const person = await sdk.estimateBuy(publicClient, REGISTRY, token, size * 3n, deployer.account.address)
      if (person === null) throw new NotTried('OpenFour gives no quote for a buy of its one live token, to a wallet or to a contract.')
      throw new Error('OpenFour quotes this buy to a wallet and not to a contract: the preset limits who may buy.')
    }
    step = 'opening the round'
    const now = (await publicClient.getBlock()).timestamp
    const creator = await wallet()
    const { id } = await sdk.createRound(
      { publicClient, wallet: creator, shoal },
      { token, ticketSize: size, minTokensPerTicket: (estimate * 70n) / 300n, minTickets: 2, maxTickets: 20, commitEnd: now + 120n, executeEnd: now + 120n + 3600n },
    )
    step = 'taking tickets'
    const buyers = [await wallet(), await wallet()]
    const vaults = []
    for (const [i, b] of buyers.entries()) {
      if (
        of.quote &&
        !(await fund(of.quote, b.account.address, size * 3n)) &&
        !(await take(of.quote, vault, b.account.address, size * 3n)) &&
        !(await buyOnOpenFour(of.quote, b, size * 3n)) &&
        !(await buyOnDex(of.quote, b, size * 3n))
      )
        throw new NotTried(`The test could not give a wallet ${row.paidIn} on the local copy.`)
      const v = sdk.vaultFromSignature(await b.signMessage({ message: sdk.vaultMessage(chainId, shoal) }), chainId, shoal)
      vaults.push(v)
      await sdk.buyTickets({ publicClient, wallet: b, shoal }, id, sdk.nextCommitments(v, id, await sdk.readTickets(publicClient, shoal, id), i === 0 ? 2 : 1), size, of.quote)
    }
    await test.increaseTime({ seconds: 121 })
    await test.mine({ blocks: 1 })
    step = 'the one buy through OpenFour'
    await sdk.execute({ publicClient, wallet: creator, shoal }, id)
    const round = await sdk.readRound(publicClient, shoal, id)
    step = 'a claim to a new address'
    const to = privateKeyToAccount(generatePrivateKey()).address
    const tickets = await sdk.readTickets(publicClient, shoal, id)
    const mine = sdk.findTickets(vaults[1]!, id, tickets)
    const zero = '0x0000000000000000000000000000000000000000' as Address
    const proof = await sdk.proveSpend(mine[0]!.identity, tickets, { chainId, shoal, round: id, action: sdk.ACTION_CLAIM, to, relayer: zero, fee: 0n }, ARTIFACTS)
    await sdk.claim({ publicClient, wallet: creator, shoal }, { id, proof, to, relayer: zero, fee: 0n })
    const got = await publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [to] })
    step = 'the audit'
    const { checks } = await sdk.auditRound(publicClient, shoal, id)
    const bad = checks.filter((c) => !c.ok)
    const per = `${formatUnits(round.tokensPerTicket, info.decimals)} ${info.symbol} a ticket`
    if (got !== round.tokensPerTicket) {
      row.result = 'does not work'
      row.detail = `The buy is made (${per}) but a claim delivers ${formatUnits(got, info.decimals)}: the token takes a part of every transfer.`
    } else if (bad.length) {
      row.result = 'does not work'
      row.detail = `The audit fails: ${bad.map((c) => c.name).join('; ')}`
    } else {
      row.result = 'works'
      row.detail = `Bought, ${per}; a claim paid a new address in full; all ${checks.length} audit checks pass.`
    }
  } catch (e) {
    row.result = e instanceof NotTried ? 'not tried' : 'does not work'
    row.detail = e instanceof NotTried ? e.message : `Stops at ${step}: ${why(e)}`
  }
  console.log(`${row.result.padEnd(13)} ${row.name.padEnd(34)} ${row.symbol ?? ''} ${row.detail}`)
}

const out = { registry: REGISTRY, core, block: Number(forkBlock), lookedBack: Number(SPAN), rows }
fs.writeFileSync(process.env.OUT ?? new URL('../docs/presets.json', import.meta.url), `${JSON.stringify(out, null, 2)}\n`)
const n = (r: Row['result']) => rows.filter((x) => x.result === r).length
console.log(`${rows.length} presets: ${n('works')} work, ${n('does not work')} do not, ${n('not tried')} had no live token`)
process.exit(0)
