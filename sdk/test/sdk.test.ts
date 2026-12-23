import { describe, expect, it } from 'vitest'
import { encodeAbiParameters, keccak256, zeroAddress, type Address } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import * as sdk from '../src/index.js'

const SHOAL = '0x00000000000000000000000000000000000000a1' as Address
const OTHER = '0x00000000000000000000000000000000000000a2' as Address
const TO = '0x00000000000000000000000000000000000000b1' as Address
const RELAYER = '0x00000000000000000000000000000000000000c1' as Address
const ARTIFACTS = { base: new URL('../../web/public/artifacts', import.meta.url).pathname }
const signer = privateKeyToAccount(keccak256('0x01'))
const sign = (chainId: number, shoal: Address) => signer.signMessage({ message: sdk.vaultMessage(chainId, shoal) })

describe('ticket keys', () => {
  it('gives the same key for the same wallet, and another per chain and contract', async () => {
    const a = sdk.vaultFromSignature(await sign(56, SHOAL), 56, SHOAL)
    const b = sdk.vaultFromSignature(await sign(56, SHOAL), 56, SHOAL)
    const c = sdk.vaultFromSignature(await sign(97, SHOAL), 97, SHOAL)
    const d = sdk.vaultFromSignature(await sign(56, OTHER), 56, OTHER)
    expect(a.master).toBe(b.master)
    expect(new Set([a.master, c.master, d.master]).size).toBe(3)
  })

  it('names the chain and the contract in what the wallet signs', () => {
    const m = sdk.vaultMessage(56, SHOAL)
    expect(m).toContain('56')
    expect(m.toLowerCase()).toContain(SHOAL.toLowerCase())
  })

  it('makes random keys that differ', () => {
    expect(sdk.randomVault(56, SHOAL).master).not.toBe(sdk.randomVault(56, SHOAL).master)
  })

  it('reads back a saved key and refuses anything else', () => {
    const v = sdk.randomVault(56, SHOAL)
    expect(sdk.parseVault(JSON.stringify(v))).toEqual(v)
    for (const bad of ['', 'x', '{}', '[]', 'null', JSON.stringify({ ...v, master: '0x12' }), JSON.stringify({ ...v, master: 5 })]) expect(() => sdk.parseVault(bad)).toThrow()
  })

  it('gives every round and every ticket its own identity', () => {
    const v = sdk.randomVault(56, SHOAL)
    const seen = new Set<bigint>()
    for (const round of [1n, 2n, 3n]) for (let n = 0; n < 5; n++) seen.add(sdk.ticketIdentity(v, round, n).commitment)
    expect(seen.size).toBe(15)
    expect(sdk.ticketIdentity(v, 1n, 0).commitment).toBe(sdk.ticketIdentity(v, 1n, 0).commitment)
  })

  it('finds its own tickets among others, and picks unused ones next', () => {
    const me = sdk.randomVault(56, SHOAL)
    const them = sdk.randomVault(56, SHOAL)
    const mine = sdk.nextCommitments(me, 7n, [], 2)
    const theirs = sdk.nextCommitments(them, 7n, mine, 3)
    const more = sdk.nextCommitments(me, 7n, [...mine, ...theirs], 2)
    const all = [mine[0]!, theirs[0]!, mine[1]!, theirs[1]!, theirs[2]!, ...more]
    expect(new Set(all).size).toBe(7)
    const found = sdk.findTickets(me, 7n, all)
    expect(found.map((t) => t.index)).toEqual([0, 2, 5, 6])
    expect(found.map((t) => t.n)).toEqual([0, 1, 2, 3])
    expect(sdk.findTickets(them, 7n, all).map((t) => t.index)).toEqual([1, 3, 4])
    expect(sdk.findTickets(me, 8n, all)).toEqual([])
  })
})

describe('what a proof signs', () => {
  it('matches the contract for the spend scope', () => {
    const want = BigInt(keccak256(encodeAbiParameters([{ type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }], ['shoal.spend', 56n, SHOAL, 3n])))
    expect(sdk.spendScope(56, SHOAL, 3n)).toBe(want)
  })

  it('changes with the chain, the contract and the round', () => {
    const s = new Set([sdk.spendScope(56, SHOAL, 1n), sdk.spendScope(97, SHOAL, 1n), sdk.spendScope(56, OTHER, 1n), sdk.spendScope(56, SHOAL, 2n)])
    expect(s.size).toBe(4)
  })

  it('changes with every part of the request', () => {
    const base = sdk.messageFor(1, TO, RELAYER, 10n, 5n)
    const others = [
      sdk.messageFor(2, TO, RELAYER, 10n, 5n),
      sdk.messageFor(1, RELAYER, RELAYER, 10n, 5n),
      sdk.messageFor(1, TO, TO, 10n, 5n),
      sdk.messageFor(1, TO, RELAYER, 11n, 5n),
      sdk.messageFor(1, TO, RELAYER, 10n, 6n),
    ]
    expect(new Set([base, ...others]).size).toBe(6)
    expect(sdk.messageFor(1, TO, RELAYER, 10n)).toBe(sdk.messageFor(1, TO, RELAYER, 10n, 0n))
  })

  it('keeps a pass apart from a spend, and passes apart by label', () => {
    expect(sdk.passScope(56, SHOAL, 1n, 'chat')).not.toBe(sdk.spendScope(56, SHOAL, 1n))
    expect(sdk.passScope(56, SHOAL, 1n, 'chat')).not.toBe(sdk.passScope(56, SHOAL, 1n, 'vote'))
  })
})

describe('proofs', () => {
  const vault = sdk.randomVault(56, SHOAL)
  const other = sdk.randomVault(56, SHOAL)
  const tickets = [...sdk.nextCommitments(vault, 1n, [], 2), ...sdk.nextCommitments(other, 1n, [], 3)]
  const mine = sdk.findTickets(vault, 1n, tickets)

  it('makes a spend proof that verifies, with the nullifier foretold', async () => {
    const p = await sdk.proveSpend(
      mine[0]!.identity,
      tickets,
      { chainId: 56, shoal: SHOAL, round: 1n, action: sdk.ACTION_CLAIM, to: TO, relayer: RELAYER, fee: 3n, gift: 2n },
      ARTIFACTS,
    )
    expect(await sdk.verifyOffchain(p)).toBe(true)
    expect(p.message).toBe(sdk.messageFor(sdk.ACTION_CLAIM, TO, RELAYER, 3n, 2n))
    expect(p.scope).toBe(sdk.spendScope(56, SHOAL, 1n))
    expect(p.nullifier).toBe(sdk.spendNullifier(mine[0]!.identity, 56, SHOAL, 1n))
    expect(p.merkleTreeRoot).toBe(sdk.groupOf(tickets).root)
    // any change breaks it
    expect(await sdk.verifyOffchain({ ...p, message: p.message + 1n })).toBe(false)
    expect(await sdk.verifyOffchain({ ...p, nullifier: p.nullifier + 1n })).toBe(false)
    // it survives the trip through JSON
    expect(sdk.proofFromJson(JSON.parse(JSON.stringify(sdk.proofToJson(p))))).toEqual(p)
  }, 60_000)

  // The privacy claim as a test: the same request made with two different tickets, of two different wallets,
  // leaves the same public record but for the mark and the proof itself, and neither of those is among,
  // or computed from, anything the round has published.
  it('shows the same public record whichever ticket makes the claim', async () => {
    const theirs = sdk.findTickets(other, 1n, tickets)
    const req = { chainId: 56, shoal: SHOAL, round: 1n, action: sdk.ACTION_CLAIM, to: TO, relayer: RELAYER, fee: 3n, gift: 2n } as const
    const [a, b] = await Promise.all([sdk.proveSpend(mine[0]!.identity, tickets, req, ARTIFACTS), sdk.proveSpend(theirs[1]!.identity, tickets, req, ARTIFACTS)])
    expect(await sdk.verifyOffchain(a)).toBe(true)
    expect(await sdk.verifyOffchain(b)).toBe(true)
    // What a watcher gets besides the mark and the proof points is identical.
    const open = (p: sdk.Proof) => ({ depth: p.merkleTreeDepth, root: p.merkleTreeRoot, message: p.message, scope: p.scope })
    expect(open(a)).toEqual(open(b))
    expect(a.nullifier).not.toBe(b.nullifier)
    // Neither mark is one of the round's published tickets, and the request for a relay names no ticket.
    expect(tickets).not.toContain(a.nullifier)
    expect(tickets).not.toContain(b.nullifier)
    const wire = (p: sdk.Proof) => JSON.stringify(sdk.relayRequest(56, SHOAL, 1n, 'claim', TO, RELAYER, { fee: 3n, gift: 2n }, p))
    for (const t of tickets) {
      expect(wire(a)).not.toContain(t.toString())
      expect(wire(b)).not.toContain(t.toString())
    }
    // Take the proofs' own fields away and the two requests are the same text.
    const bare = (p: sdk.Proof) => {
      const r = sdk.relayRequest(56, SHOAL, 1n, 'claim', TO, RELAYER, { fee: 3n, gift: 2n }, p)
      return JSON.stringify({ ...r, proof: { ...r.proof, nullifier: '', points: [] } })
    }
    expect(bare(a)).toBe(bare(b))
    // The same ticket proving twice gives different proof points and the same mark: the points carry no fingerprint of the ticket.
    const again = await sdk.proveSpend(mine[0]!.identity, tickets, req, ARTIFACTS)
    expect(again.nullifier).toBe(a.nullifier)
    expect(again.points).not.toEqual(a.points)
  }, 120_000)

  it('gives two tickets of one wallet unrelated nullifiers', () => {
    expect(sdk.spendNullifier(mine[0]!.identity, 56, SHOAL, 1n)).not.toBe(sdk.spendNullifier(mine[1]!.identity, 56, SHOAL, 1n))
  })

  it('refuses to prove for a ticket that is not in the round', async () => {
    const stranger = sdk.ticketIdentity(sdk.randomVault(56, SHOAL), 1n, 0)
    await expect(sdk.proveSpend(stranger, tickets, { chainId: 56, shoal: SHOAL, round: 1n, action: sdk.ACTION_CLAIM, to: TO }, ARTIFACTS)).rejects.toThrow()
  })

  it('refuses a fee with no relayer, and a gift on a refund', async () => {
    await expect(
      sdk.proveSpend(mine[0]!.identity, tickets, { chainId: 56, shoal: SHOAL, round: 1n, action: sdk.ACTION_CLAIM, to: TO, relayer: zeroAddress, fee: 1n }, ARTIFACTS),
    ).rejects.toThrow(/relayer/)
    await expect(
      sdk.proveSpend(mine[0]!.identity, tickets, { chainId: 56, shoal: SHOAL, round: 1n, action: sdk.ACTION_REFUND, to: TO, relayer: RELAYER, fee: 1n, gift: 1n }, ARTIFACTS),
    ).rejects.toThrow(/gift/)
  })

  it('makes a pass that parses back, and refuses text that is no pass', async () => {
    const pass = await sdk.provePass(mine[1]!.identity, tickets, { chainId: 56, shoal: SHOAL, round: 1n, label: 'chat', holder: TO }, ARTIFACTS)
    const back = sdk.parsePass(JSON.stringify(pass))
    expect(back).toEqual(pass)
    expect(await sdk.verifyOffchain(sdk.proofFromJson(back.proof))).toBe(true)
    expect(sdk.proofFromJson(back.proof).nullifier).not.toBe(sdk.spendNullifier(mine[1]!.identity, 56, SHOAL, 1n))
    for (const bad of [
      '',
      '{}',
      'null',
      '[]',
      '{"kind":"x"}',
      JSON.stringify({ ...pass, holder: 'me' }),
      JSON.stringify({ ...pass, proof: { ...pass.proof, points: ['1'] } }),
      JSON.stringify({ ...pass, proof: { ...pass.proof, nullifier: '-1' } }),
    ])
      expect(() => sdk.parsePass(bad)).toThrow()
  }, 60_000)
})

describe('disclosures', () => {
  it('reads back what it wrote and refuses anything else', () => {
    const d = { kind: 'shoal-disclosure', version: 1, chainId: 56, shoal: SHOAL, round: '3', ticketSecret: `0x${'11'.repeat(32)}`, note: 'x' }
    expect(sdk.parseDisclosure(JSON.stringify(d))).toEqual(d)
    for (const bad of [
      '',
      'null',
      '{}',
      JSON.stringify({ ...d, kind: 'shoal-pass' }),
      JSON.stringify({ ...d, ticketSecret: '0x11' }),
      JSON.stringify({ ...d, round: '-1' }),
      JSON.stringify({ ...d, shoal: 'x' }),
      JSON.stringify({ ...d, note: 5 }),
    ])
      expect(() => sdk.parseDisclosure(bad)).toThrow()
  })

  it('gives each ticket its own secret, which stands for that ticket', () => {
    const v = sdk.randomVault(56, SHOAL)
    expect(sdk.ticketSeed(v, 1n, 0)).not.toBe(sdk.ticketSeed(v, 1n, 1))
    expect(sdk.ticketSeed(v, 1n, 0)).not.toBe(sdk.ticketSeed(v, 2n, 0))
    expect(sdk.identityFromSeed(sdk.ticketSeed(v, 1n, 0)).commitment).toBe(sdk.ticketIdentity(v, 1n, 0).commitment)
  })
})

describe('relayer fees', () => {
  it('takes the stated part, rounded down', () => {
    expect(sdk.relayFee(100, 10_000n)).toBe(100n)
    expect(sdk.relayFee(100, 99n)).toBe(0n)
    expect(sdk.relayFee(0, 10n ** 30n)).toBe(0n)
    expect(sdk.relayFee(1000, 10n ** 30n)).toBe(10n ** 29n)
  })

  it('writes a request as plain text numbers', () => {
    const p = { merkleTreeDepth: 1n, merkleTreeRoot: 2n, nullifier: 3n, message: 4n, scope: 5n, points: [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n] as const }
    const r = sdk.relayRequest(56, SHOAL, 9n, 'claim', TO, RELAYER, { fee: 10n ** 20n, gift: 7n }, p as unknown as sdk.Proof)
    expect(r.round).toBe('9')
    expect(r.fee).toBe('100000000000000000000')
    expect(r.gift).toBe('7')
    expect(JSON.parse(JSON.stringify(r))).toEqual(r)
  })
})
