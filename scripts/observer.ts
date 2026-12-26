// What someone who only watches the chain can work out about a round: the
// attacker's side of the privacy claim, run against a real round. It uses no
// ticket key and nothing but a node.
//   RPC=https://bsc-testnet-rpc.publicnode.com SHOAL=0x... ROUND=9 npx tsx scripts/observer.ts
//   [OUT=file.json] writes what it found; [SINCE=block] a block before which the contract did not exist
import fs from 'node:fs'
import { createPublicClient, http, type Address } from 'viem'
import * as sdk from '../sdk/src/index.js'

const RPC = process.env.RPC ?? 'https://bsc-testnet-rpc.publicnode.com'
const SHOAL = (process.env.SHOAL ?? JSON.parse(fs.readFileSync(new URL('../web/src/deployments/bscTestnet.json', import.meta.url), 'utf8')).shoal) as Address
const ROUND = BigInt(process.env.ROUND ?? 1)
const client = createPublicClient({ transport: http(RPC) })

const started = Date.now()
const o = await sdk.observe(client, SHOAL, ROUND, { ...(process.env.SINCE ? { since: BigInt(process.env.SINCE) } : {}) })
const pct = (x: number) => `${(x * 100).toFixed(1)}%`
const tickets = (n: number) => `${n} ticket${n === 1 ? '' : 's'}`
console.log(`Round ${ROUND} of ${SHOAL}: ${o.round.state}, ${o.round.tickets} tickets, ${o.paidOut} paid out (read in ${((Date.now() - started) / 1000).toFixed(1)} s)`)
console.log(`\nWho paid (public), and who first funded each wallet:`)
const funded = (f: sdk.Funding) =>
  f.state === 'found'
    ? `first coin from ${f.funder}${f.role ? ` (${f.role === 'payer' ? 'a paying wallet' : `the round's ${f.role}`})` : ''}${f.busy ? `, a busy address (${f.busy.contract ? 'a contract' : `${f.busy.sent} transactions sent`}): not grouped` : ''}`
    : f.state === 'hidden'
      ? 'first coin from inside a contract call'
      : 'first funding not read'
for (const p of o.payers) console.log(`  ${p.wallet}  ${tickets(p.tickets)}  group ${p.group + 1}  ${funded(p.funding)}`)
console.log(`\nOwner groups by first funding:`)
for (const [i, g] of o.groups.entries())
  if (g.wallets.length > 1 || g.role)
    console.log(
      `  group ${i + 1}: ${g.wallets.length} wallet${g.wallets.length === 1 ? '' : 's'}, ${tickets(g.tickets)}${g.funder ? `, funded by ${g.funder}` : ''}${g.role ? ` (${g.role})` : ''}`,
    )
console.log(`  ${o.summary.groups}`)
for (const r of o.summary.relations) console.log(`  ${r}`)
console.log(`\nWhere payouts went (public), and what joins each to a paying wallet:`)
for (const r of o.receivers) {
  const head = `  ${r.address}  ${tickets(r.tickets)}`
  if (r.linkedTo) console.log(`${head}  LINKED to ${r.linkedTo}`)
  else
    console.log(
      `${head}  not linked, ${r.acted ? 'has acted since' : 'has done nothing yet'}${r.guess ? `; best guess ${r.guess.wallet}, right ${pct(r.guess.chance)} of the time` : ''}${r.guessByGroup ? `; by owner group, group ${r.guessByGroup.group + 1}, right ${pct(r.guessByGroup.chance)}` : ''}`,
    )
  for (const c of r.clues) console.log(`      - ${sdk.clueText(c)}`)
}
console.log(`\nHow the ${o.splits.claims} claims were sent:`)
for (const s of o.splits.byRelayer) console.log(`  ${s.relayer ? `through relayer ${s.relayer}` : 'sent directly'}: ${s.claims}`)
for (const s of o.splits.byGift) console.log(`  ${s.gift ? 'with' : 'without'} a gift of coin: ${s.claims}`)
// The fee and the gift of every relayed claim are public. One pair for each part says nothing; a pair few claims carry sets them apart.
if (o.splits.byAmounts.length > 0)
  console.log(`  fees and gifts the relayed claims carry: ${o.splits.byAmounts.length} different pair${o.splits.byAmounts.length === 1 ? '' : 's'}`)
for (const s of o.splits.byAmounts) console.log(`    fee ${s.fee}, gift ${s.gift}, through ${s.relayer}: ${s.claims}`)
console.log(`\n${o.summary.receivers}`)
console.log(o.summary.headline)
if (o.bestGuess !== null)
  console.log(
    `For an address that is not tied, the observer's best guess is right ${pct(o.bestGuess)} of the time by wallet${o.bestGuessByGroup !== null ? ` and ${pct(o.bestGuessByGroup)} by owner group` : ''}; with no information it would be ${pct(1 / Math.max(1, o.payers.length))} by wallet.`,
  )
console.log(`\nNot looked at:`)
for (const n of o.notChecked) console.log(`  - ${n}`)
if (process.env.OUT) fs.writeFileSync(process.env.OUT, `${JSON.stringify(o, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`)
