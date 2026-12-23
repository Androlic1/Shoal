// What someone who only watches the chain can work out about a round: the
// attacker's side of the privacy claim, run against a real round. It uses no
// ticket key and nothing but a node.
//   RPC=https://bsc-testnet-rpc.publicnode.com SHOAL=0x... ROUND=9 npx tsx scripts/observer.ts
//   [OUT=file.json] writes what it found
import fs from 'node:fs'
import { createPublicClient, http, type Address } from 'viem'
import * as sdk from '../sdk/src/index.js'

const RPC = process.env.RPC ?? 'https://bsc-testnet-rpc.publicnode.com'
const SHOAL = (process.env.SHOAL ?? JSON.parse(fs.readFileSync(new URL('../web/src/deployments/bscTestnet.json', import.meta.url), 'utf8')).shoal) as Address
const ROUND = BigInt(process.env.ROUND ?? 1)
const client = createPublicClient({ transport: http(RPC) })

const o = await sdk.observe(client, SHOAL, ROUND)
const pct = (x: number) => `${(x * 100).toFixed(1)}%`
console.log(`Round ${ROUND} of ${SHOAL}: ${o.round.state}, ${o.round.tickets} tickets, ${o.paidOut} paid out`)
console.log(`\nWho paid (public):`)
for (const p of o.payers) console.log(`  ${p.wallet}  ${p.tickets} ticket${p.tickets === 1 ? '' : 's'}`)
console.log(`\nWhere payouts went (public), and what joins each to a paying wallet:`)
for (const r of o.receivers) {
  const head = `  ${r.address}  ${r.tickets} ticket${r.tickets === 1 ? '' : 's'}`
  if (r.linkedTo) console.log(`${head}  LINKED to ${r.linkedTo}`)
  else console.log(`${head}  not linked${r.guess ? `; best guess ${r.guess.wallet}, right ${pct(r.guess.chance)} of the time` : ''}`)
  for (const c of r.clues) console.log(`      - ${sdk.clueText(c)}`)
}
console.log(`\n${o.linked} of ${o.receivers.length} receiving addresses are tied to a paying wallet by the chain itself.`)
if (o.bestGuess !== null)
  console.log(`For the rest, the observer's best guess is right ${pct(o.bestGuess)} of the time; with no information it would be ${pct(1 / Math.max(1, o.payers.length))}.`)
console.log(`\nNot looked at:`)
for (const n of o.notChecked) console.log(`  - ${n}`)
if (process.env.OUT) fs.writeFileSync(process.env.OUT, `${JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`)
