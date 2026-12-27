import { describe, expect, it } from 'vitest'
import { encodeAbiParameters, getAddress, keccak256, recoverMessageAddress, zeroAddress, type Address, type PublicClient } from 'viem'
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
    const want = (part: number) =>
      BigInt(
        keccak256(
          encodeAbiParameters([{ type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }, { type: 'uint8' }], ['shoal.spend', 56n, SHOAL, 3n, part]),
        ),
      )
    expect(sdk.spendScope(56, SHOAL, 3n)).toBe(want(0))
    expect(sdk.spendScope(56, SHOAL, 3n, 5)).toBe(want(5))
  })

  it('gives every part of a share a scope of its own', () => {
    const scopes = Array.from({ length: 8 }, (_, part) => sdk.spendScope(56, SHOAL, 3n, part))
    expect(new Set(scopes).size).toBe(8)
    expect(scopes).not.toContain(sdk.spendScope(56, SHOAL, 4n, 0))
  })

  it('matches the contract for an invitation, and names the wallet and the tickets', () => {
    const scope = BigInt(keccak256(encodeAbiParameters([{ type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'uint256' }], ['shoal.invitation', 56n, SHOAL, 3n])))
    expect(sdk.invitationScope(56, SHOAL, 3n)).toBe(scope)
    expect(sdk.invitationScope(56, SHOAL, 3n)).not.toBe(sdk.spendScope(56, SHOAL, 3n))
    const message = BigInt(keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256[]' }], [TO, [7n, 8n]])))
    expect(sdk.invitationMessage(TO, [7n, 8n])).toBe(message)
    const others = [sdk.invitationMessage(RELAYER, [7n, 8n]), sdk.invitationMessage(TO, [8n, 7n]), sdk.invitationMessage(TO, [7n]), sdk.invitationMessage(TO, [7n, 8n, 9n])]
    expect(new Set([message, ...others]).size).toBe(5)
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

  it('refuses a fee with no relayer, and any action but a claim', async () => {
    await expect(
      sdk.proveSpend(mine[0]!.identity, tickets, { chainId: 56, shoal: SHOAL, round: 1n, action: sdk.ACTION_CLAIM, to: TO, relayer: zeroAddress, fee: 1n }, ARTIFACTS),
    ).rejects.toThrow(/relayer/)
    await expect(
      sdk.proveSpend(mine[0]!.identity, tickets, { chainId: 56, shoal: SHOAL, round: 1n, action: 2 as never, to: TO, relayer: RELAYER, fee: 1n }, ARTIFACTS),
    ).rejects.toThrow(/only as a claim/)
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

describe('shares in parts', () => {
  const round = { tokensPerTicket: 1_000_003n, backPerTicket: 10n, parts: 4, bought: true, boughtAt: 1_000n, claimDelay: 60, partInterval: 3_600 }
  it('pays equal parts and gives the remainder to the last', () => {
    expect([0, 1, 2, 3].map((p) => sdk.partShare(round, p).tokens)).toEqual([250_000n, 250_000n, 250_000n, 250_003n])
    expect([0, 1, 2, 3].map((p) => sdk.partShare(round, p).back)).toEqual([2n, 2n, 2n, 4n])
    expect(sdk.partShare(round, 4)).toEqual({ tokens: 0n, back: 0n })
    expect(sdk.partShare({ ...round, parts: 1 }, 0)).toEqual({ tokens: 1_000_003n, back: 10n })
  })
  it('adds up to the whole share for any number of parts', () => {
    for (let parts = 1; parts <= 8; parts++) {
      const r = { tokensPerTicket: 999_999_999_937n, backPerTicket: 12_345n, parts }
      const all = Array.from({ length: parts }, (_, p) => sdk.partShare(r, p))
      expect(all.reduce((a, b) => a + b.tokens, 0n)).toBe(r.tokensPerTicket)
      expect(all.reduce((a, b) => a + b.back, 0n)).toBe(r.backPerTicket)
    }
  })
  it('opens each part one interval after the one before, and none before the buy', () => {
    expect([0, 1, 3].map((p) => sdk.partOpensAt(round, p))).toEqual([1_060n, 4_660n, 11_860n])
    expect(sdk.partOpensAt({ ...round, bought: false }, 2)).toBe(0n)
  })
  it('counts every part of every ticket as a claim', () => {
    expect(sdk.claimsInAll({ tickets: 7, parts: 4 })).toBe(28)
    expect(sdk.claimsInAll({ tickets: 7, parts: 1 })).toBe(7)
  })
  it('caps the fee at a tenth of the part', () => {
    expect(sdk.maxFee(round as never, 0)).toBe(25_000n)
    expect(sdk.maxFee(round as never, 3)).toBe(25_000n)
  })
  it('gives the parts of one ticket marks that have nothing in common', () => {
    const v = sdk.randomVault(56, SHOAL)
    const id = sdk.ticketIdentity(v, 1n, 0)
    const marks = Array.from({ length: 8 }, (_, part) => sdk.spendNullifier(id, 56, SHOAL, 1n, part))
    expect(new Set(marks).size).toBe(8)
    expect(marks[0]).toBe(sdk.spendNullifier(id, 56, SHOAL, 1n))
  })
  it('waits for a later part by its own time', async () => {
    const at = (now: bigint) => ({ getBlock: async () => ({ timestamp: now }) }) as never
    const r = { claimDelay: 0, claimsOpenAt: 1_000n, partInterval: 600 }
    expect(await sdk.claimsOpenIn(at(1_000n), r, 0)).toBe(0)
    expect(await sdk.claimsOpenIn(at(1_000n), r, 1)).toBe(600)
    expect(await sdk.claimsOpenIn(at(1_700n), r, 2)).toBe(500)
    expect(await sdk.claimsOpenIn(at(2_200n), r, 2)).toBe(0)
  })
  it('names the part in a relay request only when it is not the first', () => {
    const p = { merkleTreeDepth: 1n, merkleTreeRoot: 2n, nullifier: 3n, message: 4n, scope: 5n, points: [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n] as const }
    expect('part' in sdk.relayRequest(56, SHOAL, 9n, 'claim', TO, RELAYER, { fee: 1n, gift: 0n }, p as unknown as sdk.Proof)).toBe(false)
    expect(sdk.relayRequest(56, SHOAL, 9n, 'claim', TO, RELAYER, { fee: 1n, gift: 0n }, p as unknown as sdk.Proof, 3).part).toBe(3)
  })
  it('waits any length of time in steps a timer can take', async () => {
    let ran = 0
    sdk.after(20, () => ran++)
    await new Promise((ok) => setTimeout(ok, 60))
    expect(ran).toBe(1)
  })
})

describe('private invitations', () => {
  const vault = sdk.randomVault(56, SHOAL)
  const other = sdk.randomVault(56, SHOAL)
  it('gives a vault an invitation key apart from its ticket keys', () => {
    const c = sdk.invitationIdentity(vault).commitment
    expect(c).toBe(sdk.invitationIdentity(vault, 0).commitment)
    expect(c).not.toBe(sdk.invitationIdentity(vault, 1).commitment)
    expect(c).not.toBe(sdk.invitationIdentity(other).commitment)
    for (let n = 0; n < 4; n++) expect(c).not.toBe(sdk.ticketIdentity(vault, 0n, n).commitment)
  })
  it('writes a code that reads back, and refuses a mistyped one', () => {
    const c = sdk.invitationIdentity(vault).commitment
    const code = sdk.invitationCode(c)
    expect(code).toMatch(/^shoal-invite-[0-9a-z]+-[0-9a-z]{4}$/)
    expect(sdk.parseInvitationCode(code)).toBe(c)
    expect(sdk.parseInvitationCode(`  ${code.toUpperCase()} `)).toBe(c)
    const i = 'shoal-invite-'.length + 3
    const typo = code.slice(0, i) + (code[i] === 'a' ? 'b' : 'a') + code.slice(i + 1)
    for (const bad of ['', 'x', TO, typo, code.slice(0, -1), `${code}0`, sdk.invitationCode(0n)]) expect(() => sdk.parseInvitationCode(bad)).toThrow()
  })
  it('reads a pasted list, once each, and names what is not a code', () => {
    const a = sdk.invitationCode(sdk.invitationIdentity(vault).commitment)
    const b = sdk.invitationCode(sdk.invitationIdentity(other).commitment)
    const r = sdk.parseInvitationCodes(`${a}, ${b}\nnot-a-code\n${a}\n\n${TO}`)
    expect(r.commitments).toEqual([sdk.invitationIdentity(vault).commitment, sdk.invitationIdentity(other).commitment])
    expect(r.repeats).toBe(1)
    expect(r.bad).toEqual([
      { line: 2, text: 'not-a-code' },
      { line: 5, text: TO },
    ])
  })
  it('makes a proof for one wallet and its tickets, with the mark foretold, and none for a stranger', async () => {
    const invitations = [sdk.invitationIdentity(other).commitment, sdk.invitationIdentity(vault).commitment, 12345n]
    const commitments = sdk.nextCommitments(vault, 4n, [], 2)
    const where = { chainId: 56, shoal: SHOAL, round: 4n, wallet: TO, commitments }
    const p = await sdk.proveInvitation(sdk.invitationIdentity(vault), invitations, where, ARTIFACTS)
    expect(await sdk.verifyOffchain(p)).toBe(true)
    expect(p.scope).toBe(sdk.invitationScope(56, SHOAL, 4n))
    expect(p.message).toBe(sdk.invitationMessage(TO, commitments))
    expect(p.nullifier).toBe(sdk.invitationNullifier(sdk.invitationIdentity(vault), 56, SHOAL, 4n))
    expect(p.nullifier).not.toBe(sdk.invitationNullifier(sdk.invitationIdentity(vault), 56, SHOAL, 5n))
    expect(p.merkleTreeRoot).toBe(sdk.groupOf(invitations).root)
    // Relabelled for another wallet, it no longer verifies.
    expect(await sdk.verifyOffchain({ ...p, message: sdk.invitationMessage(RELAYER, commitments) })).toBe(false)
    await expect(sdk.proveInvitation(sdk.invitationIdentity(sdk.randomVault(56, SHOAL)), invitations, where, ARTIFACTS)).rejects.toThrow(/not among/)
  }, 60_000)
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

describe('the quote of a relayer', () => {
  // A round that paid 0.0003 of coin for 300,000 tokens a ticket, shares in three parts.
  const round = { parts: 3, quote: null, ticketSize: 3n * 10n ** 14n, backPerTicket: 0n, tokensPerTicket: 300_000n * 10n ** 18n }
  const part = 100_000n * 10n ** 18n
  const terms = { feeBps: 100, gift: 2n * 10n ** 13n, marginBps: 2500 }

  it('is the stated part of the share when the relayer lays out nothing', () => {
    expect(sdk.fixedQuote(terms, round, 0, false, 0n)).toEqual({ fee: part / 100n, gift: 0n })
    expect(sdk.fixedQuote({ ...terms, gift: 0n }, round, 2, true, 0n)).toEqual({ fee: part / 100n, gift: 0n })
  })

  it('charges gas and a gift at the price the round bought at, with the margin', () => {
    // A part cost 1e14 of coin, so 1e12 of coin is a hundredth of it; with a quarter on top, 1.25 hundredths.
    expect(sdk.fixedQuote({ ...terms, gift: 10n ** 12n }, round, 0, true, 0n)).toEqual({ fee: part / 100n + (part * 125n) / 10_000n, gift: 10n ** 12n })
    expect(sdk.fixedQuote(terms, round, 0, false, 10n ** 12n)).toEqual({ fee: part / 100n + (part * 125n) / 10_000n, gift: 0n })
    expect(sdk.fixedQuote({ ...terms, gift: 10n ** 12n, marginBps: 0 }, round, 0, true, 10n ** 12n).fee).toBe(part / 100n + (part * 2n) / 100n)
  })

  it('depends on nothing but the round, the part and the settings', () => {
    const a = sdk.fixedQuote(terms, round, 1, true, 0n)
    expect(sdk.fixedQuote(terms, { ...round }, 1, true, 0n)).toEqual(a)
    // Every part of an evenly divided share is quoted alike.
    expect(sdk.fixedQuote(terms, round, 0, true, 0n)).toEqual(a)
    // The last part carries what the division left over, and its fee follows its own share.
    const odd = { ...round, tokensPerTicket: round.tokensPerTicket + 2n }
    expect(sdk.partShare(odd, 2).tokens).toBe(part + 2n)
    // Two smallest units more than the other parts: seen in the fee only where the fee is the whole share.
    expect(sdk.fixedQuote({ ...terms, feeBps: 10_000 }, odd, 2, false, 0n).fee).toBe(part + 2n)
    expect(sdk.fixedQuote({ ...terms, feeBps: 10_000 }, odd, 1, false, 0n).fee).toBe(part)
  })

  it('cuts the gift to what the room under the limit pays for', () => {
    // The limit is a tenth of the part; the relayer's own hundredth leaves nine. Nine hundredths of 1e14, less the margin.
    const q = sdk.fixedQuote(terms, round, 0, true, 0n)
    expect(q.fee).toBe(part / 10n)
    expect(q.gift).toBe((9n * 10n ** 12n * 10_000n) / 12_500n)
    // A ticket large enough carries the whole gift under the limit.
    const large = { ...round, ticketSize: 10n ** 15n }
    const whole = sdk.fixedQuote(terms, large, 0, true, 0n)
    expect(whole.gift).toBe(terms.gift)
    expect(whole.fee).toBeLessThan(part / 10n)
  })

  it('leaves the gift out when the room pays for too little, and refuses when gas alone is over the limit', () => {
    const small = { ...round, ticketSize: 3n * 10n ** 13n }
    // Nine hundredths of 1e13 with the margin taken off is 7.2e11, under the smallest gift worth sending.
    expect(sdk.fixedQuote(terms, small, 0, true, 0n)).toEqual({ fee: part / 100n, gift: 0n })
    expect(() => sdk.fixedQuote(terms, small, 0, false, 10n ** 12n)).toThrow(sdk.RelayRefused)
    expect(() => sdk.fixedQuote(terms, round, 3, false, 0n)).toThrow(sdk.RelayRefused)
  })

  it('takes the price from what the buy spent, not from the ticket price', () => {
    const half = { ...round, ticketSize: 6n * 10n ** 14n, backPerTicket: 3n * 10n ** 14n }
    expect(sdk.fixedQuote(terms, half, 0, true, 0n)).toEqual(sdk.fixedQuote(terms, round, 0, true, 0n))
    expect(() => sdk.fixedQuote(terms, { ...round, backPerTicket: round.ticketSize }, 0, true, 0n)).toThrow(sdk.RelayRefused)
  })

  it('serves a round in another asset only without gas and without a gift', () => {
    const other = { ...round, quote: TO }
    expect(sdk.fixedQuote(terms, other, 0, true, 0n)).toEqual({ fee: part / 100n, gift: 0n })
    expect(() => sdk.fixedQuote(terms, other, 0, false, 1n)).toThrow(sdk.RelayRefused)
  })
})

describe('a pasted list of wallets', () => {
  const a = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as Address
  const b = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC' as Address
  it('reads lines, commas, semicolons and spaces', () => {
    const r = sdk.parseWallets(`${a}\n${b.toLowerCase()}, ${a};  ${b}\n\n`)
    expect(r.wallets).toEqual([a, b])
    expect(r.repeats).toBe(2)
    expect(r.bad).toEqual([])
  })
  it('names what is not an address, with its line, and never the zero address', () => {
    const r = sdk.parseWallets(`${a}\nalice.bnb, 0x1234\n${zeroAddress}`)
    expect(r.wallets).toEqual([a])
    expect(r.bad).toEqual([
      { line: 2, text: 'alice.bnb' },
      { line: 2, text: '0x1234' },
      { line: 3, text: zeroAddress },
    ])
  })
  it('takes an address in any case and gives it back with its checksum', () => {
    expect(sdk.parseWallets(a.toUpperCase().replace('0X', '0x')).wallets).toEqual([a])
    expect(sdk.parseWallets('').wallets).toEqual([])
  })
})

describe('a claim that waits for a round to open its claims', () => {
  const at = (now: bigint) => ({ getBlock: async () => ({ timestamp: now }) }) as never
  it('is due at once in a round with no delay, and before a buy is made', async () => {
    expect(await sdk.claimsOpenIn(at(100n), { claimDelay: 0, claimsOpenAt: 0n })).toBe(0)
    expect(await sdk.claimsOpenIn(at(100n), { claimDelay: 600, claimsOpenAt: 0n })).toBe(0)
  })
  it('waits exactly until the time by the chain clock', async () => {
    expect(await sdk.claimsOpenIn(at(100n), { claimDelay: 600, claimsOpenAt: 700n })).toBe(600)
    expect(await sdk.claimsOpenIn(at(699n), { claimDelay: 600, claimsOpenAt: 700n })).toBe(1)
    expect(await sdk.claimsOpenIn(at(700n), { claimDelay: 600, claimsOpenAt: 700n })).toBe(0)
    expect(await sdk.claimsOpenIn(at(9_000n), { claimDelay: 600, claimsOpenAt: 700n })).toBe(0)
  })
  it('refuses with the time in words a person can read', () => {
    const e = new sdk.ClaimsNotOpen(30, 1_800_000_000n)
    expect(e).toBeInstanceOf(sdk.RelayRefused)
    expect(e.opensIn).toBe(30)
    expect(e.message).toContain('2027-01-15T08:00:00Z')
  })
})

describe('the observer: owner groups from first funding', () => {
  const w = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
  const found = (funder: Address, extra: Partial<Extract<sdk.Funding, { state: 'found' }>> = {}): sdk.Funding => ({
    state: 'found',
    funder,
    block: 1n,
    role: null,
    busy: null,
    ...extra,
  })
  const hidden: sdk.Funding = { state: 'hidden', block: 1n }
  const unknown: sdk.Funding = { state: 'unknown' }
  const X = w(0xa1)
  const Y = w(0xa2)
  const BUSY = w(0xb1)

  it('puts wallets with the same first funder in one group, and leaves the rest alone', () => {
    const groups = sdk.ownerGroups([
      { wallet: w(1), tickets: 3, funding: found(X) },
      { wallet: w(2), tickets: 1, funding: found(Y) },
      { wallet: w(3), tickets: 2, funding: found(X) },
      { wallet: w(4), tickets: 2, funding: hidden },
      { wallet: w(5), tickets: 1, funding: unknown },
    ])
    expect(groups.map((g) => g.wallets)).toEqual([[w(1), w(3)], [w(4)], [w(2)], [w(5)]])
    expect(groups[0]).toMatchObject({ tickets: 5, funder: X, role: null })
    expect(groups[2]).toMatchObject({ tickets: 1, funder: Y })
    expect(groups[1]).toMatchObject({ funder: null, funders: [] })
  })
  it('never joins two wallets whose funding is hidden or unknown', () => {
    const groups = sdk.ownerGroups([
      { wallet: w(1), tickets: 1, funding: hidden },
      { wallet: w(2), tickets: 1, funding: hidden },
      { wallet: w(3), tickets: 1, funding: unknown },
      { wallet: w(4), tickets: 1, funding: unknown },
    ])
    expect(groups).toHaveLength(4)
  })
  it('does not group by a busy funder', () => {
    const busy = { sent: 250_000, contract: false }
    const groups = sdk.ownerGroups([
      { wallet: w(1), tickets: 2, funding: found(BUSY, { busy }) },
      { wallet: w(2), tickets: 2, funding: found(BUSY, { busy }) },
      { wallet: w(3), tickets: 1, funding: found(X) },
      { wallet: w(4), tickets: 1, funding: found(X) },
    ])
    expect(groups.map((g) => g.wallets)).toEqual([[w(3), w(4)], [w(1)], [w(2)]])
    expect(groups[1]!.funder).toBeNull()
  })
  it('joins a paying wallet with the wallets it funded, however much it has sent, and through chains', () => {
    const groups = sdk.ownerGroups([
      { wallet: w(1), tickets: 1, funding: hidden },
      { wallet: w(2), tickets: 1, funding: found(w(1), { role: 'payer' }) },
      { wallet: w(3), tickets: 1, funding: found(w(2), { role: 'payer' }) },
      { wallet: w(4), tickets: 1, funding: found(X) },
      { wallet: w(5), tickets: 1, funding: found(w(4), { role: 'payer' }) },
      { wallet: w(6), tickets: 1, funding: found(X) },
      { wallet: w(7), tickets: 5, funding: unknown },
    ])
    expect(groups.map((g) => g.wallets)).toEqual([[w(7)], [w(1), w(2), w(3)], [w(4), w(5), w(6)]])
    expect(groups[1]).toMatchObject({ role: 'payer', funder: null })
    expect(groups[1]!.funders.map((f) => f.address)).toEqual([w(1), w(2)])
    expect(groups[2]!.funders.map((f) => f.address)).toEqual([X, w(4)])
  })
  it('names a group funded by the opener, the runner or a relayer, the opener first', () => {
    const groups = sdk.ownerGroups([
      { wallet: w(1), tickets: 1, funding: found(X, { role: 'opener' }) },
      { wallet: w(2), tickets: 1, funding: found(X, { role: 'opener' }) },
      { wallet: w(3), tickets: 1, funding: found(Y, { role: 'relayer' }) },
      { wallet: w(4), tickets: 1, funding: found(w(1), { role: 'payer' }) },
    ])
    expect(groups.map((g) => [g.wallets.length, g.role])).toEqual([
      [3, 'opener'],
      [1, 'relayer'],
    ])
  })
  it('compares addresses without regard to case', () => {
    const mixed = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8' as Address
    const groups = sdk.ownerGroups([
      { wallet: w(1), tickets: 1, funding: found(mixed) },
      { wallet: w(2), tickets: 1, funding: found(mixed.toLowerCase() as Address) },
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]!.funders).toHaveLength(1)
  })
})

describe('the observer: the guess by wallet and by owner group', () => {
  const w = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
  it('for one ticket, is the share of the tickets left: the largest wallet, and the largest group', () => {
    const g = sdk.guessOf(
      [
        { wallet: w(1), left: 3, group: 0 },
        { wallet: w(2), left: 2, group: 1 },
        { wallet: w(3), left: 2, group: 1 },
        { wallet: w(4), left: 1, group: 1 },
        { wallet: w(5), left: 2, group: 2 },
      ],
      1,
    )
    expect(g.wallet).toEqual({ wallet: w(1), chance: 3 / 10 })
    expect(g.group).toEqual({ group: 1, chance: 5 / 10 })
    expect(g.walletsThatFit).toBe(5)
  })
  it('for several tickets, counts the ways one owner could hold them all', () => {
    const g = sdk.guessOf(
      [
        { wallet: w(1), left: 3, group: 0 },
        { wallet: w(2), left: 2, group: 1 },
        { wallet: w(3), left: 2, group: 1 },
        { wallet: w(4), left: 1, group: 2 },
      ],
      3,
    )
    // By wallet only the wallet with three fits. By group: 1 way from group 0, C(4,3) = 4 from group 1.
    expect(g.wallet).toEqual({ wallet: w(1), chance: 1 })
    expect(g.walletsThatFit).toBe(1)
    expect(g.group).toEqual({ group: 1, chance: 4 / 5 })
  })
  it('is certain when all paying wallets are one group, and leaves out wallets that are ruled out', () => {
    const one = sdk.guessOf(
      [
        { wallet: w(1), left: 2, group: 0 },
        { wallet: w(2), left: 2, group: 0 },
      ],
      1,
    )
    expect(one.wallet!.chance).toBe(0.5)
    expect(one.group).toEqual({ group: 0, chance: 1 })
    const ruled = sdk.guessOf(
      [
        { wallet: w(1), left: 5, group: 0, out: true },
        { wallet: w(2), left: 1, group: 1 },
        { wallet: w(3), left: 1, group: 2 },
      ],
      1,
    )
    expect(ruled.wallet!.chance).toBe(0.5)
    expect(ruled.group!.chance).toBe(0.5)
  })
  it('has no guess when no ticket is left to guess among', () => {
    const g = sdk.guessOf([{ wallet: w(1), left: 0, group: 0 }], 1)
    expect(g).toEqual({ wallet: null, group: null, walletsThatFit: 0 })
  })
})

describe('the observer: choices that split the crowd', () => {
  const R1 = '0x00000000000000000000000000000000000000r1'.replace(/r/g, 'a') as Address
  const R2 = '0x00000000000000000000000000000000000000r2'.replace(/r/g, 'a') as Address
  const claims = [
    ...Array.from({ length: 9 }, () => ({ relayer: R1, gift: true })),
    { relayer: R1, gift: false },
    { relayer: R2, gift: true },
    { relayer: zeroAddress, gift: false },
  ]
  it('counts claims by relayer and by gift, largest first', () => {
    const { splits } = sdk.claimSplits(claims)
    expect(splits).toEqual({
      claims: 12,
      byRelayer: [
        { relayer: R1, claims: 10 },
        { relayer: R2, claims: 1 },
        { relayer: null, claims: 1 },
      ],
      byGift: [
        { gift: true, claims: 10 },
        { gift: false, claims: 2 },
      ],
    })
  })
  it('gives a lead to a claim whose choices fewer than a third share, and says which choice', () => {
    const { rare } = sdk.claimSplits(claims)
    expect(rare.slice(0, 9).every((x) => x === null)).toBe(true)
    expect(sdk.clueText(rare[9]!)).toBe('one of only 2 claims of 12 without a gift of coin')
    expect(sdk.clueText(rare[10]!)).toBe(`the only claim of 12 sent through relayer ${R2}`)
    expect(sdk.clueText(rare[11]!)).toBe('the only claim of 12 sent directly, without a relayer, and one of only 2 claims without a gift of coin')
  })
  it('names the pair when only the pair is rare', () => {
    // Each relayer and each choice of gift has half the claims; one pairing has a single claim.
    const mixed = [
      ...Array.from({ length: 5 }, () => ({ relayer: R1, gift: true })),
      { relayer: R1, gift: false },
      ...Array.from({ length: 5 }, () => ({ relayer: R2, gift: false })),
      { relayer: R2, gift: true },
    ]
    const { rare } = sdk.claimSplits(mixed)
    expect(rare.filter((x) => x !== null)).toHaveLength(2)
    expect(sdk.clueText(rare[5]!)).toBe(`the only claim of 12 sent through relayer ${R1} without a gift of coin`)
    expect(sdk.clueText(rare[11]!)).toBe(`the only claim of 12 sent through relayer ${R2} that carried a gift of coin`)
  })
  it('gives no lead at exactly a third, in a crowd that is even, or when there is one claim', () => {
    const third = [...Array.from({ length: 2 }, () => ({ relayer: R1, gift: true })), { relayer: R2, gift: true }]
    expect(sdk.claimSplits(third).rare.every((x) => x === null)).toBe(true)
    expect(sdk.claimSplits([{ relayer: R1, gift: true }]).rare).toEqual([null])
    expect(sdk.claimSplits([]).splits).toEqual({ claims: 0, byRelayer: [], byGift: [] })
  })
})

describe('the observer: claims that carry the same rare amounts', () => {
  const R1 = '0x00000000000000000000000000000000000000a1' as Address
  const to = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
  const claim = (n: number, part: number, fee: bigint, gift: bigint, relayer: Address = R1) => ({ relayer, part, fee, gift, to: to(n) })

  it('finds nothing where every claim of a part carries one fee and one gift', () => {
    // A fixed quote: twelve tickets in two parts, the last part a little larger.
    const claims = [...Array.from({ length: 12 }, (_, i) => claim(i + 1, 0, 100n, 7n)), ...Array.from({ length: 12 }, (_, i) => claim(i + 101, 1, 101n, 7n))]
    const { byAmounts, leads } = sdk.amountLeads(claims)
    expect(leads.every((x) => x === null)).toBe(true)
    expect(byAmounts).toEqual([
      { relayer: R1, fee: '100', gift: '7', claims: 12 },
      { relayer: R1, fee: '101', gift: '7', claims: 12 },
    ])
  })

  it('joins the parts of one sitting when the fee followed the price of the moment', () => {
    // Ten holders asked at one price; one holder asked later for both parts of a ticket, to two new addresses.
    const claims = [
      ...Array.from({ length: 10 }, (_, i) => claim(i + 1, 0, 100n, 7n)),
      ...Array.from({ length: 10 }, (_, i) => claim(i + 101, 1, 100n, 7n)),
      claim(50, 0, 93n, 6n),
      claim(51, 1, 93n, 6n),
    ]
    const { byAmounts, leads } = sdk.amountLeads(claims)
    expect(leads.slice(0, 20).every((x) => x === null)).toBe(true)
    expect(leads[20]).toEqual({ kind: 'same-amounts', fee: '93', gift: '6', others: 1, claims: 2, of: 22 })
    expect(leads[21]).toEqual(leads[20])
    expect(sdk.clueText(leads[20]!)).toBe(
      "its claim carried exactly the fee and the gift of 1 other receiving address, amounts that only 2 of the round's 22 claims carry: likely claims asked for in one sitting",
    )
    expect(byAmounts[0]).toEqual({ relayer: R1, fee: '100', gift: '7', claims: 20 })
    expect(byAmounts[1]).toEqual({ relayer: R1, fee: '93', gift: '6', claims: 2 })
  })

  it('gives no lead for rare amounts that only one address carries, or that go twice to one address', () => {
    const claims = [...Array.from({ length: 10 }, (_, i) => claim(i + 1, 0, 100n, 7n)), claim(50, 0, 93n, 6n), claim(60, 0, 91n, 6n), claim(60, 0, 91n, 6n)]
    expect(sdk.amountLeads(claims).leads.every((x) => x === null)).toBe(true)
  })

  it('compares a claim with claims of its own kind: one relayer, one part, with or without a gift', () => {
    // Two claims without a gift among ten with one: a choice, already reported as such, and not rare amounts.
    const claims = [...Array.from({ length: 10 }, (_, i) => claim(i + 1, 0, 100n, 7n)), claim(50, 0, 20n, 0n), claim(51, 0, 20n, 0n)]
    expect(sdk.amountLeads(claims).leads.every((x) => x === null)).toBe(true)
    // Claims sent directly carry no fee and are not compared.
    const direct = [...Array.from({ length: 10 }, (_, i) => claim(i + 1, 0, 100n, 7n)), claim(50, 0, 0n, 0n, zeroAddress), claim(51, 0, 0n, 0n, zeroAddress)]
    const seen = sdk.amountLeads(direct)
    expect(seen.leads.every((x) => x === null)).toBe(true)
    expect(seen.byAmounts).toEqual([{ relayer: R1, fee: '100', gift: '7', claims: 10 }])
  })

  it('gives no lead at exactly a third', () => {
    const claims = [claim(1, 0, 100n, 7n), claim(2, 0, 100n, 7n), claim(3, 0, 100n, 7n), claim(4, 0, 100n, 7n), claim(5, 0, 93n, 6n), claim(6, 0, 93n, 6n)]
    expect(sdk.amountLeads(claims).leads.every((x) => x === null)).toBe(true)
  })
})

describe('the observer: the summary', () => {
  const w = (n: number) => `0x${n.toString(16).padStart(40, '0')}` as Address
  const X = w(0xa1)
  const payers = (fundings: sdk.Funding[], tickets = 2) => {
    const list = fundings.map((funding, i) => ({ wallet: w(i + 1), tickets, funding }))
    const groups = sdk.ownerGroups(list)
    return { groups, payers: list.map((p) => ({ ...p, group: groups.findIndex((g) => g.wallets.includes(p.wallet)) })) }
  }
  const found = (funder: Address, extra: Partial<Extract<sdk.Funding, { state: 'found' }>> = {}): sdk.Funding => ({
    state: 'found',
    funder,
    block: 1n,
    role: null,
    busy: null,
    ...extra,
  })
  const status = (tied: number, acted: number, inert: number) => [
    ...Array.from({ length: tied }, () => ({ status: 'tied' as const })),
    ...Array.from({ length: acted }, () => ({ status: 'acted' as const })),
    ...Array.from({ length: inert }, () => ({ status: 'inert' as const })),
  ]

  it('says that one owner group hides nothing between owners', () => {
    const s = sdk.summarize({ ...payers(Array.from({ length: 24 }, () => found(X))), receivers: status(0, 0, 24) })
    expect(s.groups).toBe('24 paying wallets, 1 owner group by first funding: between owners this round hides nothing.')
    expect(s.headline).toBe(
      'None of the 24 receiving addresses that are not tied has done anything since it was paid: there is nothing to test yet, and "not tied" is no evidence. All paying wallets are one owner group, so between owners there is nothing left to hide.',
    )
    expect(s).toMatchObject({ tied: 0, acted: 0, inert: 24 })
  })
  it('says how many groups there are and how much the largest holds', () => {
    const fundings = [...Array.from({ length: 6 }, () => found(X)), ...Array.from({ length: 18 }, (_, i) => found(w(0x100 + (i % 3))))]
    const s = sdk.summarize({ ...payers(fundings), receivers: status(1, 2, 3) })
    expect(s.groups).toBe('24 paying wallets in 4 owner groups by first funding; the largest holds 12 of 48 tickets.')
    expect(s.receivers).toBe('6 receiving addresses: 1 tied to a paying wallet; 2 have acted since and are not tied; 3 have done nothing yet: nothing to test.')
    expect(s.headline).toBe('2 receiving addresses have acted since being paid and nothing ties them to a wallet; 3 more have done nothing yet.')
  })
  it('says what it could not read and what it did not group, and names relations', () => {
    const s = sdk.summarize({
      ...payers([
        { state: 'hidden', block: 1n },
        { state: 'unknown' },
        found(w(0xb1), { busy: { sent: 9000, contract: false } }),
        found(w(0xc1), { role: 'opener' }),
        found(w(0xc2), { role: 'runner' }),
      ]),
      receivers: status(0, 1, 0),
    })
    expect(s.groups).toBe(
      '5 paying wallets, no two tied by first funding. The first funding of 2 could not be read; nothing is assumed about them. 1 was funded by a busy address, not grouped.',
    )
    expect(s.relations).toEqual(["1 paying wallet got its first coin from the round's opener.", "1 paying wallet got its first coin from the round's runner."])
    expect(s.receivers).toBe('1 receiving address: 0 tied to a paying wallet; 1 has acted since and is not tied; 0 have done nothing yet: nothing to test.')
    expect(s.headline).toBe('1 receiving address has acted since being paid and nothing ties it to a wallet.')
  })
  it('handles a round with nothing paid out, and one where everything is tied', () => {
    const p = payers([found(X), found(w(0xa2))])
    expect(sdk.summarize({ ...p, receivers: [] })).toMatchObject({
      receivers: 'No ticket has been claimed yet.',
      headline: 'Nothing has been paid out, so there is nothing to join.',
    })
    expect(sdk.summarize({ ...p, receivers: status(3, 0, 0) }).headline).toBe('Every receiving address is tied to a paying wallet.')
    expect(sdk.summarize({ ...payers([found(X)]), receivers: [] }).groups).toBe('1 paying wallet: there is no crowd to hide in.')
  })
})

describe('amounts in the audit', () => {
  it('are written in whole units, cut and never rounded up', () => {
    expect(sdk.units(5131544705934439910217n, 18)).toBe('5,131.544705')
    expect(sdk.units(1_000_000n * 10n ** 18n, 18)).toBe('1,000,000')
    expect(sdk.units(1999999n, 6)).toBe('1.999999')
    expect(sdk.units(1500000000000000000n, 18)).toBe('1.5')
    expect(sdk.units(0n, 18)).toBe('0')
  })
  it('keep a very small amount readable', () => {
    expect(sdk.units(1n, 18)).toBe('0.000000000000000001')
    expect(sdk.units(123456789n, 18)).toBe('0.0000000001234')
    expect(sdk.units(2_000_000_000_000_000n, 18)).toBe('0.002')
  })
})

describe('a sealed launch', () => {
  it('names the opener, the sealed time and the roster for the module, and refuses more than 14 days', () => {
    const three = [{ type: 'address' }, { type: 'uint64' }, { type: 'uint256' }] as const
    expect(sdk.sealedTradeParams(TO, 86_400)).toBe(encodeAbiParameters(three, [TO, 86_400n, 0n]))
    expect(sdk.sealedTradeParams(TO, 86_400, 0n)).toBe(sdk.sealedTradeParams(TO, 86_400))
    expect(sdk.sealedTradeParams(TO, 86_400, 7n)).toBe(encodeAbiParameters(three, [TO, 86_400n, 7n]))
    expect(() => sdk.sealedTradeParams(TO, sdk.MAX_SEALED_TIME + 1)).toThrow('14 days')
    expect(() => sdk.sealedTradeParams(TO, 0)).toThrow('14 days')
    expect(() => sdk.sealedTradeParams(TO, 86_400, -1n)).toThrow('number')
    // The module from before rosters takes two values; the first two of the three are the same.
    const before = sdk.sealedTradeParamsBeforeRosters(TO, 86_400)
    expect(before).toBe(encodeAbiParameters([{ type: 'address' }, { type: 'uint64' }], [TO, 86_400n]))
    expect(sdk.sealedTradeParams(TO, 86_400, 7n).startsWith(before)).toBe(true)
    expect(() => sdk.sealedTradeParamsBeforeRosters(TO, 0)).toThrow('14 days')
  })

  it('writes the roster into the creation, and none for a preset from before rosters', () => {
    const t = { presetId: 7n, name: 'Tide', symbol: 'TIDE', maxSupply: 10n, saleAmount: 8n, raiseAmount: 3n, sealedFor: 3600 }
    expect(sdk.sealedLaunchOf(OTHER, t, TO).tradeParams).toBe(sdk.sealedTradeParams(TO, 3600, 0n))
    expect(sdk.sealedLaunchOf(OTHER, { ...t, roster: 0n }, TO).tradeParams).toBe(sdk.sealedTradeParams(TO, 3600, 0n))
    expect(sdk.sealedLaunchOf(OTHER, { ...t, roster: 5n }, TO).tradeParams).toBe(sdk.sealedTradeParams(TO, 3600, 5n))
    expect(sdk.sealedLaunchOf(OTHER, t, TO, true).tradeParams).toBe(sdk.sealedTradeParamsBeforeRosters(TO, 3600))
    expect(() => sdk.sealedLaunchOf(OTHER, { ...t, roster: 5n }, TO, true)).toThrow('before rosters')
  })

  it('binds the signature for a creation to the chain, the creator and the arguments', () => {
    const l = { presetId: 7n, name: 'Tide', symbol: 'TIDE', maxSupply: 10n, saleAmount: 8n, raiseAmount: 3n, quoteAsset: zeroAddress, tradeParams: sdk.sealedTradeParams(TO, 3600) }
    const args = sdk.encodeCreateArgs(l, 1n, 2n)
    const digest = sdk.creationDigest(56, TO, args)
    expect(digest).toBe(sdk.creationDigest(56, TO, args))
    const others = [sdk.creationDigest(97, TO, args), sdk.creationDigest(56, RELAYER, args), sdk.creationDigest(56, TO, sdk.encodeCreateArgs({ ...l, symbol: 'EBB' }, 1n, 2n))]
    expect(new Set([digest, ...others]).size).toBe(4)
  })
})

describe('the rules for an opening round', () => {
  const good = { minTickets: 30, maxPerWallet: 3, minWallets: 10, claimDelay: 0, parts: 2, partInterval: 3600 }

  it('are the numbers the module is built with', () => {
    expect(sdk.OPENING_RULES).toEqual({ minWallets: 10, shareDivisor: 10, minParts: 2, minReleaseTime: 3600 })
    expect(sdk.openingRuleBroken(good)).toBeNull()
    // The smallest round that meets them: ten wallets, one ticket each.
    expect(sdk.openingRuleBroken({ ...good, minTickets: 10, maxPerWallet: 1 })).toBeNull()
  })

  it('refuse a round that fewer than ten wallets can fill', () => {
    expect(sdk.openingRuleBroken({ ...good, minWallets: 9 })).toContain('at least 10 different wallets')
    expect(sdk.openingRuleBroken({ ...good, minWallets: 0 })).toContain('at least 10 different wallets')
  })

  it('refuse a round in which one wallet may hold more than a tenth', () => {
    expect(sdk.openingRuleBroken({ ...good, maxPerWallet: 0 })).toContain('limit per wallet')
    expect(sdk.openingRuleBroken({ ...good, minTickets: 29 })).toContain('must be 30 or more')
    expect(sdk.openingRuleBroken({ ...good, maxPerWallet: 4 })).toContain('must be 40 or more')
  })

  it('refuse a round that pays every share at once, or all of it within the hour', () => {
    expect(sdk.openingRuleBroken({ ...good, parts: 1, partInterval: 0, claimDelay: 86_400 })).toContain('at least 2 parts')
    expect(sdk.openingRuleBroken({ ...good, partInterval: 3599 })).toContain('an hour or more')
    // The wait before the first part counts toward the hour.
    expect(sdk.openingRuleBroken({ ...good, parts: 3, partInterval: 1500, claimDelay: 600 })).toBeNull()
    expect(sdk.openingRuleBroken({ ...good, parts: 3, partInterval: 1499, claimDelay: 600 })).toContain('an hour or more')
  })

  it('refuse a round whose buy can still be made after the seal ends', () => {
    const sealedUntil = 1_800_000_000n
    expect(sdk.openingRuleBroken({ ...good, executeEnd: sealedUntil }, sealedUntil)).toBeNull()
    expect(sdk.openingRuleBroken({ ...good, executeEnd: sealedUntil - 1n }, sealedUntil)).toBeNull()
    const late = sdk.openingRuleBroken({ ...good, executeEnd: sealedUntil + 1n }, sealedUntil)
    expect(late).toContain('after the token has opened to everyone')
    expect(late).toContain('2027-01-15T08:00:01Z')
    expect(late).toContain('2027-01-15T08:00:00Z')
    // The seal one hour, the buy possible for a day: the round a module without this rule would have named.
    expect(sdk.openingRuleBroken({ ...good, executeEnd: sealedUntil + 82_800n }, sealedUntil)).not.toBeNull()
    // Without the seal's end only the other rules are checked, and they come first.
    expect(sdk.openingRuleBroken({ ...good, executeEnd: sealedUntil + 1n })).toBeNull()
    expect(sdk.openingRuleBroken({ ...good, minWallets: 9, executeEnd: sealedUntil + 1n }, sealedUntil)).toContain('at least 10 different wallets')
  })

  it('are known by the tag of the module that holds them', () => {
    expect(sdk.SEALED_OPENING_TAG).toBe('module.trade.shoal_sealed_opening_v6')
    expect(sdk.SEALED_OPENING_TAG_ROSTER_OF_ANY_MOMENT).toBe('module.trade.shoal_sealed_opening_v5')
    expect(sdk.SEALED_OPENING_TAG_BEFORE_ROSTERS).toBe('module.trade.shoal_sealed_opening_v4')
    expect(sdk.SEALED_OPENING_TAG_BEFORE_END_RULE).toBe('module.trade.shoal_sealed_opening_v3')
    expect(sdk.SEALED_OPENING_TAG_BEFORE_RULES).toBe('module.trade.shoal_sealed_opening_v2')
  })
})

describe('the signer of sealed launches', () => {
  const key = keccak256('0x02')
  const launchSigner = privateKeyToAccount(key)
  const signing = { presetId: 7n, maxSupply: 10n, saleAmount: 8n, raiseAmount: 3n }
  const WRAPPED = '0x00000000000000000000000000000000000000d1' as Address
  const CORE = '0x00000000000000000000000000000000000000d2' as Address
  const MODULE = '0x00000000000000000000000000000000000000d3' as Address
  const REGISTRY = '0x00000000000000000000000000000000000000d4' as Address
  const ROSTERS = '0x00000000000000000000000000000000000000d5' as Address
  const good = { creator: TO, name: 'Tide', symbol: 'TIDE', sealedFor: 86_400 }
  /// A chain as the signer reads it, with one thing changed at a time. Roster 3 is kept by RELAYER and roster 4 by TO; there is no other.
  const chain = (
    o: { chainId?: number; signer?: Address; active?: boolean; createEnabled?: boolean; tag?: string; shoal?: Address; noPreset?: boolean; noModule?: boolean } = {},
  ) =>
    ({
      getChainId: async () => o.chainId ?? 97,
      getBlock: async () => ({ timestamp: 1_000_000n }),
      readContract: async ({ functionName, address, args }: { functionName: string; address: Address; args?: readonly unknown[] }) => {
        if ((functionName === 'descriptor' || functionName === 'shoal') && address !== MODULE) throw new Error('no contract there')
        if (functionName === 'openFourCore') return CORE
        if (functionName === 'signer') return o.signer ?? launchSigner.address
        if (functionName === 'wrappedNative') return WRAPPED
        if (functionName === 'getPreset') {
          if (o.noPreset) throw new Error('no such preset')
          return { id: 7n, active: o.active ?? true, createEnabled: o.createEnabled ?? true, tradeModuleId: keccak256('0x03') }
        }
        if (functionName === 'getModuleImplementation') {
          if (o.noModule) throw new Error('no such module')
          return MODULE
        }
        if (functionName === 'descriptor') return ['0x0000000000000000', o.tag ?? sdk.SEALED_OPENING_TAG, '2.0.0']
        if (functionName === 'shoal') return o.shoal ?? SHOAL
        if (functionName === 'rosters') {
          if ((o.tag ?? sdk.SEALED_OPENING_TAG) !== sdk.SEALED_OPENING_TAG) throw new Error('no such function')
          return ROSTERS
        }
        if (address === ROSTERS) {
          const id = (args as [bigint])[0]
          if (functionName === 'keeperOf') return id === 3n ? RELAYER : id === 4n ? TO : zeroAddress
          if (functionName === 'nameOf') return 'Members'
          if (functionName === 'sizeOf') return 12n
          if (functionName === 'rootOf') return 99n
        }
        throw new Error(`unexpected read ${functionName}`)
      },
    }) as unknown as PublicClient
  const desk = (o: Parameters<typeof chain>[0] = {}, localCopy = false) => sdk.openLaunchDesk(chain(o), REGISTRY, SHOAL, signing, launchSigner.address, localCopy)

  it('reads a request of four sane values and nothing else', () => {
    expect(sdk.readLaunchRequest(good)).toEqual({ ...good, creator: getAddress(TO) })
    expect(sdk.readLaunchRequest({ ...good, creator: `0x${TO.slice(2).toUpperCase()}` }).creator).toBe(getAddress(TO))
    const refused: [unknown, string][] = [
      [null, 'must name'],
      ['x', 'must name'],
      [[good], 'must name'],
      [{ ...good, creator: '0x12' }, 'creator'],
      [{ ...good, creator: zeroAddress }, 'creator'],
      [{ ...good, creator: 5 }, 'creator'],
      [{ ...good, name: '' }, 'name'],
      [{ ...good, name: ' Tide' }, 'name'],
      [{ ...good, name: 'x'.repeat(33) }, 'name'],
      [{ ...good, name: 'Ti\nde' }, 'name'],
      [{ ...good, name: 'Ti\u202ede' }, 'name'],
      [{ ...good, symbol: 'tide' }, 'symbol'],
      [{ ...good, symbol: '' }, 'symbol'],
      [{ ...good, symbol: 'ABCDEFGHIJK' }, 'symbol'],
      [{ ...good, symbol: 'TI DE' }, 'symbol'],
      [{ ...good, sealedFor: sdk.MIN_SEALED_TIME - 1 }, 'sealed time'],
      [{ ...good, sealedFor: sdk.MAX_SEALED_TIME + 1 }, 'sealed time'],
      [{ ...good, sealedFor: 3600.5 }, 'sealed time'],
      [{ ...good, sealedFor: '86400' }, 'sealed time'],
      [{ ...good, createArgs: '0x00' }, 'nothing else'],
      [{ ...good, presetId: 1 }, 'nothing else'],
      [{ ...good, roster: 3, rosters: ROSTERS }, 'nothing else'],
      [{ ...good, roster: -1 }, 'roster'],
      [{ ...good, roster: 1.5 }, 'roster'],
      [{ ...good, roster: '3' }, 'roster'],
      [{ ...good, roster: null }, 'roster'],
      [{ ...good, roster: 2 ** 60 }, 'roster'],
    ]
    for (const [body, why] of refused) expect(() => sdk.readLaunchRequest(body), JSON.stringify(body)).toThrow(why)
    expect(() => sdk.readLaunchRequest({ ...good, name: '' })).toThrow(sdk.LaunchRefused)
    // A roster is named by its number; none, or zero, is no roster, and reads back without the word.
    expect(sdk.readLaunchRequest({ ...good, roster: 3 })).toEqual({ ...good, creator: getAddress(TO), roster: 3 })
    expect(sdk.readLaunchRequest({ ...good, roster: 0 })).toEqual({ ...good, creator: getAddress(TO) })
  })

  it('opens only on a test network, for the sealed preset of this Shoal, where the Core takes its signature', async () => {
    await expect(desk()).resolves.toEqual({ chainId: 97, core: CORE, wrappedNative: WRAPPED, signer: launchSigner.address, rosters: ROSTERS })
    // The module from before rosters holds a round to the same terms: its launches are still signed, bound to no roster.
    await expect(desk({ tag: sdk.SEALED_OPENING_TAG_BEFORE_ROSTERS })).resolves.toEqual({
      chainId: 97,
      core: CORE,
      wrappedNative: WRAPPED,
      signer: launchSigner.address,
      rosters: null,
    })
    await expect(desk({ chainId: 56 })).rejects.toThrow('test network only')
    await expect(desk({ chainId: 56 }, true)).resolves.toMatchObject({ chainId: 56 })
    await expect(desk({ noPreset: true })).rejects.toThrow('preset is not open')
    await expect(desk({ active: false })).rejects.toThrow('preset is not open')
    await expect(desk({ createEnabled: false })).rejects.toThrow('preset is not open')
    await expect(desk({ noModule: true })).rejects.toThrow('not the sealed-opening module')
    await expect(desk({ tag: 'module.trade.bonding_v1' })).rejects.toThrow('not the sealed-opening module')
    // A preset still on an earlier module is not signed for: that module would name a round that buys after the seal ends.
    await expect(desk({ tag: sdk.SEALED_OPENING_TAG_BEFORE_END_RULE })).rejects.toThrow('not the sealed-opening module')
    await expect(desk({ tag: sdk.SEALED_OPENING_TAG_BEFORE_RULES })).rejects.toThrow('not the sealed-opening module')
    await expect(desk({ shoal: OTHER })).rejects.toThrow('not the sealed-opening module')
    await expect(desk({ signer: RELAYER })).rejects.toThrow("does not take this signer's signature")
    await expect(desk({ signer: RELAYER })).rejects.toThrow(sdk.LaunchRefused)
  })

  it('signs the creation it wrote itself: this preset, these amounts, the creator as opener', async () => {
    const at = await desk()
    const signed = await sdk.signLaunch(at, signing, good, 1_000_000, 42n, (raw) => launchSigner.signMessage({ message: { raw } }))
    expect(signed.validUntil).toBe(1_000_000 + sdk.LAUNCH_VALID_FOR)
    expect(signed.createArgs).toBe(
      sdk.encodeCreateArgs({ ...signing, name: 'Tide', symbol: 'TIDE', quoteAsset: WRAPPED, tradeParams: sdk.sealedTradeParams(TO, 86_400) }, 42n, BigInt(signed.validUntil)),
    )
    expect(await recoverMessageAddress({ message: { raw: sdk.creationDigest(97, TO, signed.createArgs) }, signature: signed.signature })).toBe(launchSigner.address)
    // Not a signature for another wallet or another chain.
    expect(await recoverMessageAddress({ message: { raw: sdk.creationDigest(97, RELAYER, signed.createArgs) }, signature: signed.signature })).not.toBe(launchSigner.address)
    expect(await recoverMessageAddress({ message: { raw: sdk.creationDigest(56, TO, signed.createArgs) }, signature: signed.signature })).not.toBe(launchSigner.address)
    expect(sdk.isLaunchAskedFor(signed, WRAPPED, signing, good)).toBe(true)
    expect(sdk.isLaunchAskedFor(signed, WRAPPED, signing, { ...good, name: 'Ebb' })).toBe(false)
    expect(sdk.isLaunchAskedFor(signed, WRAPPED, signing, { ...good, creator: RELAYER })).toBe(false)
    expect(sdk.isLaunchAskedFor(signed, WRAPPED, { ...signing, presetId: 8n }, good)).toBe(false)
    expect(sdk.isLaunchAskedFor(signed, OTHER, signing, good)).toBe(false)
    expect(sdk.isLaunchAskedFor({ ...signed, createArgs: '0x1234' }, WRAPPED, signing, good)).toBe(false)
    await expect(sdk.signLaunch(at, signing, { ...good, symbol: 'tide' }, 1_000_000, 42n, async () => '0x')).rejects.toThrow(sdk.LaunchRefused)
  })

  it('signs a creation bound to the roster that was asked for, and to no other', async () => {
    const at = await desk()
    const sign = (raw: `0x${string}`) => launchSigner.signMessage({ message: { raw } })
    const bound = await sdk.signLaunch(at, signing, { ...good, roster: 3 }, 1_000_000, 42n, sign)
    expect(bound.createArgs).toBe(
      sdk.encodeCreateArgs({ ...signing, name: 'Tide', symbol: 'TIDE', quoteAsset: WRAPPED, tradeParams: sdk.sealedTradeParams(TO, 86_400, 3n) }, 42n, BigInt(bound.validUntil)),
    )
    expect(await recoverMessageAddress({ message: { raw: sdk.creationDigest(97, TO, bound.createArgs) }, signature: bound.signature })).toBe(launchSigner.address)
    expect(sdk.isLaunchAskedFor(bound, WRAPPED, signing, { ...good, roster: 3 })).toBe(true)
    expect(sdk.isLaunchAskedFor(bound, WRAPPED, signing, { ...good, roster: 4 })).toBe(false)
    expect(sdk.isLaunchAskedFor(bound, WRAPPED, signing, good)).toBe(false)
    // And a creation bound to none is not one bound to a roster.
    const plain = await sdk.signLaunch(at, signing, good, 1_000_000, 42n, sign)
    expect(plain.createArgs).not.toBe(bound.createArgs)
    expect(sdk.isLaunchAskedFor(plain, WRAPPED, signing, { ...good, roster: 3 })).toBe(false)
    expect(sdk.isLaunchAskedFor(plain, WRAPPED, signing, { ...good, roster: 0 })).toBe(true)
  })

  it('writes the creation for the module from before rosters as that module reads it, and binds none there', async () => {
    const before = await desk({ tag: sdk.SEALED_OPENING_TAG_BEFORE_ROSTERS })
    const sign = (raw: `0x${string}`) => launchSigner.signMessage({ message: { raw } })
    const signed = await sdk.signLaunch(before, signing, good, 1_000_000, 42n, sign)
    expect(signed.createArgs).toBe(
      sdk.encodeCreateArgs(
        { ...signing, name: 'Tide', symbol: 'TIDE', quoteAsset: WRAPPED, tradeParams: sdk.sealedTradeParamsBeforeRosters(TO, 86_400) },
        42n,
        BigInt(signed.validUntil),
      ),
    )
    // A wallet that asked for a launch bound to no roster takes it; one that asked for a roster does not.
    expect(sdk.isLaunchAskedFor(signed, WRAPPED, signing, good)).toBe(true)
    expect(sdk.isLaunchAskedFor(signed, WRAPPED, signing, { ...good, roster: 3 })).toBe(false)
    await expect(sdk.signLaunch(before, signing, { ...good, roster: 3 }, 1_000_000, 42n, sign)).rejects.toThrow('before rosters')
    await expect(sdk.signLaunch(before, signing, { ...good, roster: 3 }, 1_000_000, 42n, sign)).rejects.toThrow(sdk.LaunchRefused)
  })

  it('refuses a roster that is not there, and one the creator keeps, before anything is counted', async () => {
    const here = sdk.makeLaunchSigner(chain(), REGISTRY, SHOAL, { key, signing, perAddress: 1, perHour: 5 })
    await expect(here.sign('a', { ...good, roster: 9 })).rejects.toThrow('There is no roster 9.')
    await expect(here.sign('a', { ...good, roster: 4 })).rejects.toThrow('The creator keeps this roster')
    await expect(here.sign('a', { ...good, roster: 4 })).rejects.toThrow(sdk.LaunchRefused)
    const old = sdk.makeLaunchSigner(chain({ tag: sdk.SEALED_OPENING_TAG_BEFORE_ROSTERS }), REGISTRY, SHOAL, { key, signing, perAddress: 1, perHour: 5 })
    await expect(old.sign('a', { ...good, roster: 3 })).rejects.toThrow('before rosters')
    // None of the refusals used up the one signature this address may have.
    const signed = await here.sign('a', { ...good, roster: 3 })
    expect(sdk.isLaunchAskedFor(signed, WRAPPED, signing, { ...good, roster: 3 })).toBe(true)
    await expect(here.sign('a', { ...good, roster: 3 })).rejects.toThrow(sdk.LaunchLimit)
  })

  it('signs so many an hour for one address and so many in all', () => {
    const b = new sdk.LaunchBudget(2, 3)
    const t = 1_000_000_000
    expect(b.take('a', t)).toBeNull()
    expect(b.take('a', t + 1)).toBeNull()
    expect(b.take('a', t + 2)).toContain('this address')
    expect(b.take('b', t + 3)).toBeNull()
    expect(b.take('c', t + 4)).toContain('for this hour')
    // A refusal uses up nothing, and an hour later there is room again.
    expect(b.take('a', t + 3_600_001)).toBeNull()
    expect(b.take('c', t + 3_600_002)).toBeNull()
  })

  it('signs nothing without a key, and nothing where it may not', async () => {
    const none = sdk.makeLaunchSigner(chain(), REGISTRY, SHOAL, { signing })
    expect(await none.open()).toBe(false)
    await expect(none.sign('a', good)).rejects.toThrow('not signed here')
    const noAmounts = sdk.makeLaunchSigner(chain(), REGISTRY, SHOAL, { key })
    expect(await noAmounts.open()).toBe(false)
    await expect(noAmounts.sign('a', good)).rejects.toThrow('not signed here')
    const mainnet = sdk.makeLaunchSigner(chain({ chainId: 56 }), REGISTRY, SHOAL, { key, signing })
    expect(await mainnet.open()).toBe(false)
    await expect(mainnet.sign('a', good)).rejects.toThrow('test network only')
    const here = sdk.makeLaunchSigner(chain(), REGISTRY, SHOAL, { key, signing, perAddress: 1, perHour: 5 })
    expect(await here.open()).toBe(true)
    // A request that is wrong is refused before it is counted.
    await expect(here.sign('a', { ...good, name: '' })).rejects.toThrow('name')
    const signed = await here.sign('a', good)
    expect(sdk.isLaunchAskedFor(signed, WRAPPED, signing, good)).toBe(true)
    expect(JSON.stringify(signed).toLowerCase()).not.toContain(key.slice(2))
    await expect(here.sign('a', good)).rejects.toThrow(sdk.LaunchLimit)
    // Each signature is for a request of its own.
    expect((await here.sign('b', good)).createArgs).not.toBe(signed.createArgs)
  })
})

describe('rosters', () => {
  const ROSTERS = '0x00000000000000000000000000000000000000e1' as Address
  const KEEPER = '0x00000000000000000000000000000000000000e2' as Address
  /// A Rosters contract as it is read: roster 1 has `members`, roster 2 is empty, and there is no other.
  const contract = (members: bigint[], onRead?: (name: string, args: readonly unknown[]) => void) =>
    ({
      readContract: async ({ functionName, args = [], address }: { functionName: string; args?: readonly unknown[]; address: Address }) => {
        if (address !== ROSTERS) throw new Error('no contract there')
        onRead?.(functionName, args)
        const id = args[0] as bigint
        const list = id === 1n ? members : []
        if (functionName === 'rosterCount') return 2n
        if (functionName === 'keeperOf') return id === 1n || id === 2n ? KEEPER : zeroAddress
        if (functionName === 'nameOf') return id === 1n ? 'Early members' : 'Empty'
        if (functionName === 'sizeOf') return BigInt(list.length)
        if (functionName === 'rootOf') return list.length === 0 ? 0n : 777n
        if (functionName === 'wasRootOf') return id === 1n && (args[1] === 777n || args[1] === 555n)
        if (functionName === 'isMember') return list.includes(args[1] as bigint)
        if (functionName === 'membersOf') return list.slice(Number(args[1]), Number(args[1] as bigint) + Number(args[2]))
        throw new Error(`unexpected read ${functionName}`)
      },
    }) as unknown as PublicClient
  const codes = (n: number) => Array.from({ length: n }, (_, i) => BigInt(1000 + i))

  it('reads one roster, and none where there is none', async () => {
    const c = contract(codes(12))
    expect(await sdk.readRoster(c, ROSTERS, 1n)).toEqual({ id: 1n, name: 'Early members', keeper: KEEPER, size: 12, root: 777n })
    expect(await sdk.readRoster(c, ROSTERS, 2n)).toEqual({ id: 2n, name: 'Empty', keeper: KEEPER, size: 0, root: 0n })
    expect(await sdk.readRoster(c, ROSTERS, 3n)).toBeNull()
    expect(await sdk.readRoster(c, ROSTERS, 0n)).toBeNull()
  })

  it('lists every roster, newest first', async () => {
    const all = await sdk.readRosters(contract(codes(3)), ROSTERS)
    expect(all.map((r) => r.id)).toEqual([2n, 1n])
    expect(all.map((r) => r.size)).toEqual([0, 3])
  })

  it('reads all the codes of a roster in order, a page at a time, up to the size it had at the start', async () => {
    const members = codes(250)
    const pages: [bigint, bigint][] = []
    const c = contract(members, (name, args) => name === 'membersOf' && pages.push([args[1] as bigint, args[2] as bigint]))
    expect(await sdk.readRosterMembers(c, ROSTERS, 1n, 100)).toEqual(members)
    expect(pages).toEqual([
      [0n, 100n],
      [100n, 100n],
      [200n, 50n],
    ])
    expect(await sdk.readRosterMembers(c, ROSTERS, 2n)).toEqual([])
    // A roster that grows while it is read: the list is the one of the moment the reading began.
    const growing = [...members]
    const g = contract(growing, (name) => name === 'membersOf' && growing.push(BigInt(5000 + growing.length)))
    expect(await sdk.readRosterMembers(g, ROSTERS, 1n, 100)).toEqual(members)
  })

  it("says whether a code is on a roster, and whether a root was the roster's", async () => {
    const c = contract(codes(3))
    expect(await sdk.isRosterMember(c, ROSTERS, 1n, 1001n)).toBe(true)
    expect(await sdk.isRosterMember(c, ROSTERS, 1n, 9n)).toBe(false)
    expect(await sdk.isRosterMember(c, ROSTERS, 2n, 1001n)).toBe(false)
    expect(await sdk.wasRosterRoot(c, ROSTERS, 1n, 777n)).toBe(true)
    expect(await sdk.wasRosterRoot(c, ROSTERS, 1n, 778n)).toBe(false)
    // No list has the root zero: it is never asked.
    expect(await sdk.wasRosterRoot({} as PublicClient, ROSTERS, 1n, 0n)).toBe(false)
  })

  /// A wallet and a node that take every call and remember it.
  const sender = () => {
    const sent: { functionName: string; args: readonly unknown[] }[] = []
    const ctx = {
      rosters: ROSTERS,
      wallet: {
        account: { address: KEEPER },
        writeContract: async (request: { functionName: string; args: readonly unknown[] }) => (sent.push(request), `0x${sent.length.toString(16).padStart(64, '0')}`),
      },
      publicClient: {
        simulateContract: async (call: { functionName: string; args: readonly unknown[] }) => ({ request: call, result: 5n }),
        waitForTransactionReceipt: async ({ hash }: { hash: string }) => ({ status: 'success', transactionHash: hash }),
        getTransactionReceipt: async () => ({ logs: [{ address: ROSTERS, topics: ['0x00', `0x${(6).toString(16).padStart(64, '0')}`, '0x00'] }] }),
      },
    } as unknown as Parameters<typeof sdk.createRoster>[0]
    return { ctx, sent }
  }

  it('opens a roster with a name of 1 to 64 characters, and reads its number from the event', async () => {
    const { ctx, sent } = sender()
    expect(await sdk.createRoster(ctx, 'Early members')).toMatchObject({ id: 6n })
    expect(sent).toEqual([expect.objectContaining({ functionName: 'create', args: ['Early members'] })])
    await expect(sdk.createRoster(ctx, '')).rejects.toThrow('Give the roster a name')
    await expect(sdk.createRoster(ctx, 'x'.repeat(65))).rejects.toThrow('at most 64')
    expect(sdk.rosterNameProblem('x'.repeat(64))).toBeNull()
    // The contract counts bytes, so a name in another script is shorter than it looks.
    expect(sdk.rosterNameProblem('é'.repeat(33))).toContain('at most 64')
    expect(sent.length).toBe(1)
  })

  it('adds members in calls of at most a hundred, in order', async () => {
    const { ctx, sent } = sender()
    const list = codes(250)
    await sdk.addMembers(ctx, 1n, list)
    expect(sent.map((c) => c.functionName)).toEqual(['add', 'add', 'add'])
    expect(sent.map((c) => (c.args[1] as bigint[]).length)).toEqual([100, 100, 50])
    expect(sent.flatMap((c) => c.args[1] as bigint[])).toEqual(list)
    expect(sent.every((c) => c.args[0] === 1n)).toBe(true)
    await expect(sdk.addMembers(ctx, 1n, [])).rejects.toThrow('at least one')
    expect(sdk.memberBatches(codes(100)).length).toBe(1)
    expect(sdk.memberBatches(codes(101)).map((b) => b.length)).toEqual([100, 1])
    expect(sdk.memberBatches([])).toEqual([])
    expect(sdk.MAX_MEMBERS_PER_CALL).toBe(100)
    expect(sdk.MAX_ROSTER_MEMBERS).toBe(sdk.MAX_TICKETS)
  })

  it('gives a round the whole roster in order: what its first transaction carries, and what follows', async () => {
    const short = await sdk.rosterInvitations(contract(codes(12)), ROSTERS, 1n, 10)
    expect(short).toEqual({ invitations: codes(12), first: codes(12), more: [] })
    const long = await sdk.rosterInvitations(contract(codes(250)), ROSTERS, 1n, 10)
    expect(long.invitations).toEqual(codes(250))
    expect(long.first).toEqual(codes(250).slice(0, sdk.MAX_INVITATIONS_PER_CALL))
    expect(long.more.map((b) => b.length)).toEqual([100, 50])
    expect([...long.first, ...long.more.flat()]).toEqual(codes(250))
    // As createRound sends a long list: the first call's part, then the rest.
    expect(sdk.splitInvitations(codes(100)).more).toEqual([])
    expect(sdk.splitInvitations(codes(101)).more).toEqual([[1100n]])
  })

  it('says in words why a roster cannot serve a round', async () => {
    await expect(sdk.rosterInvitations(contract(codes(9)), ROSTERS, 1n, 10)).rejects.toThrow('This roster has 9 members, fewer than the 10 wallets the round needs.')
    await expect(sdk.rosterInvitations(contract(codes(9)), ROSTERS, 2n, 10)).rejects.toThrow('no members yet')
    // The first transaction must already carry as many codes as the round needs wallets.
    await expect(sdk.rosterInvitations(contract(codes(250)), ROSTERS, 1n, 101)).rejects.toThrow('fewer than the 101 wallets')
    expect(sdk.rosterListProblem(250, 100)).toBeNull()
    expect(sdk.rosterListProblem(1, 2)).toBe('This roster has 1 member, fewer than the 2 wallets the round needs.')
    expect(sdk.rosterListProblem(10, 10)).toBeNull()
  })
})

describe('a launch bound to a roster, read from the chain', () => {
  const REGISTRY = '0x00000000000000000000000000000000000000f1' as Address
  const CORE = '0x00000000000000000000000000000000000000f2' as Address
  const MODULE = '0x00000000000000000000000000000000000000f3' as Address
  const ROSTERS = '0x00000000000000000000000000000000000000f4' as Address
  const TOKEN = '0x00000000000000000000000000000000000000f5' as Address
  const NOW = 1_000_000n
  type Listed = { invited?: number; invitations?: number; root?: bigint; creator?: Address }
  /// A sealed token and the opener's rounds for it, as the chain gives them. The roster's root is 777 now and was 555 before its last members.
  const chain = (o: { tag?: string; roster?: bigint; rosterRoot?: bigint; openingRound?: bigint; rounds?: Listed[] } = {}) => {
    const tag = o.tag ?? sdk.SEALED_OPENING_TAG
    const rounds = o.rounds ?? []
    const roundOf = (id: bigint) => {
      const r = rounds[Number(id) - 1]!
      return {
        token: TOKEN,
        core: CORE,
        creator: r.creator ?? TO,
        runner: zeroAddress,
        quote: zeroAddress,
        maxPerWallet: 3,
        minWallets: 10,
        wallets: 0,
        commitEnd: NOW + 900n,
        executeEnd: NOW + 4500n,
        minTickets: 30,
        maxTickets: 100,
        tickets: 0,
        spent: 0,
        bought: false,
        invited: r.invited ?? 0,
        invitations: r.invitations ?? 0,
        claimDelay: 3600,
        parts: 2,
        partInterval: 3600,
        boughtAt: 0n,
        ticketSize: 1n,
        minTokensPerTicket: 1n,
        tokensPerTicket: 0n,
        backPerTicket: 0n,
      }
    }
    return {
      getBlock: async () => ({ timestamp: NOW }),
      readContract: async ({ functionName, args = [], address }: { functionName: string; args?: readonly unknown[]; address: Address }) => {
        if (functionName === 'openFourCore') return CORE
        if (functionName === 'tokens') return Object.assign(Array(20).fill(0n), { 12: MODULE, 17: true })
        if (address === MODULE) {
          if (functionName === 'descriptor') return ['0x0000000000000000', tag, '5.0.0']
          if (functionName === 'shoal') return SHOAL
          if (functionName === 'opener') return TO
          if (functionName === 'sealedUntil') return NOW + 86_400n
          if (functionName === 'openingRound') return o.openingRound ?? 0n
          if (functionName === 'opened') return false
          // The module from before rosters has none of the three.
          if (tag !== sdk.SEALED_OPENING_TAG && tag !== sdk.SEALED_OPENING_TAG_ROSTER_OF_ANY_MOMENT) throw new Error(`the module has no ${functionName}`)
          if (functionName === 'roster') return o.roster ?? 0n
          if (functionName === 'rosterRoot') return o.rosterRoot ?? 0n
          if (functionName === 'rosters') return ROSTERS
        }
        if (functionName === 'roundCount') return BigInt(rounds.length)
        if (functionName === 'roundOf') return roundOf(args[0] as bigint)
        if (functionName === 'stateOf') return 1
        if (functionName === 'invitationTreeOf') return [rounds[Number(args[0]) - 1]!.root ?? 0n, 4n, 13n]
        if (address === ROSTERS && args[0] === 3n) {
          if (functionName === 'keeperOf') return '0x00000000000000000000000000000000000000f6'
          if (functionName === 'nameOf') return 'Members'
          if (functionName === 'sizeOf') return 12n
          if (functionName === 'rootOf') return 777n
        }
        throw new Error(`unexpected read ${functionName}`)
      },
    } as unknown as PublicClient
  }

  it('reads the roster a token is bound to, and none for a token from before rosters', async () => {
    const bound = await sdk.readSealedLaunch(chain({ roster: 3n, rosterRoot: 777n, openingRound: 1n }), REGISTRY, TOKEN, SHOAL)
    expect(bound).toMatchObject({ roster: 3n, rosterRoot: 777n, rosters: ROSTERS, rules: true, endRule: true, opener: TO })
    expect(await sdk.readSealedLaunch(chain(), REGISTRY, TOKEN, SHOAL)).toMatchObject({ roster: 0n, rosterRoot: 0n, rosters: ROSTERS })
    // The module of the tokens launched before rosters answers nothing about one: read as bound to none, with every rule on terms.
    const before = await sdk.readSealedLaunch(chain({ tag: sdk.SEALED_OPENING_TAG_BEFORE_ROSTERS }), REGISTRY, TOKEN, SHOAL)
    expect(before).toMatchObject({ roster: 0n, rosterRoot: 0n, rosters: null, rules: true, endRule: true })
    expect(await sdk.readSealedLaunch(chain({ tag: sdk.SEALED_OPENING_TAG_BEFORE_END_RULE }), REGISTRY, TOKEN, SHOAL)).toMatchObject({
      roster: 0n,
      rosters: null,
      rules: true,
      endRule: false,
    })
    expect(await sdk.readSealedLaunch(chain({ tag: sdk.SEALED_OPENING_TAG_BEFORE_RULES }), REGISTRY, TOKEN, SHOAL)).toMatchObject({
      roster: 0n,
      rosters: null,
      rules: false,
      endRule: false,
    })
    expect(await sdk.readSealedLaunch(chain({ tag: 'module.trade.other' }), REGISTRY, TOKEN, SHOAL)).toBeNull()
  })

  it('says in words why a round cannot open a launch bound to a roster', () => {
    const fits = { invited: 0, invitations: 12, maxPerWallet: 3, maxTickets: 36, commitEnd: NOW + 600n }
    expect(sdk.rosterRuleBroken(3n, fits, 777n, 777n, NOW)).toBeNull()
    expect(sdk.rosterRuleBroken(3n, { ...fits, invited: 2 }, 777n, 777n, NOW)).toBe(
      'This token is bound to roster 3: its opening round must invite no wallet by address, and this round invites 2.',
    )
    expect(sdk.rosterRuleBroken(3n, { ...fits, invitations: 0 }, 0n, 777n, NOW)).toContain('this round has none')
    expect(sdk.rosterRuleBroken(3n, { ...fits, invitations: 13 }, 888n, 777n, NOW)).toContain('every code the roster has now')
    // The roster's list of an earlier moment, with its newest members left out, is not the roster.
    expect(sdk.rosterRuleBroken(3n, { ...fits, invitations: 8 }, 555n, 777n, NOW)).toContain("the roster's of an earlier moment")
    // Room for every member at the limit for one wallet, whatever the others take.
    expect(sdk.rosterRuleBroken(3n, { ...fits, maxTickets: 35 }, 777n, 777n, NOW)).toContain('12 members at 3 tickets each need 36 tickets, and the round has 35')
    expect(sdk.rosterRuleBroken(3n, { ...fits, maxPerWallet: 0 }, 777n, 777n, NOW)).toContain('must limit the tickets of one wallet')
    // Tickets stay on sale for ten minutes from the naming.
    expect(sdk.rosterRuleBroken(3n, { ...fits, commitEnd: NOW + 599n }, 777n, 777n, NOW)).toContain('at least 10 minutes after it is named')
  })

  it('takes a round that carries the roster as the one that can be named', async () => {
    const launch = await sdk.readLaunch(chain({ roster: 3n, rounds: [{ invitations: 12, root: 777n }] }), REGISTRY, SHOAL, TOKEN)
    expect(launch?.candidate?.id).toBe(1n)
    expect(launch?.unfit).toBeNull()
    // A list that was the roster's before it grew leaves members out: it cannot be named.
    const earlier = await sdk.readLaunch(chain({ roster: 3n, rounds: [{ invitations: 10, root: 555n }] }), REGISTRY, SHOAL, TOKEN)
    expect(earlier?.candidate).toBeNull()
    expect(earlier?.unfit?.why).toContain('earlier moment')
  })

  it('finds a round unfit that invites by address, has no codes, or carries another list', async () => {
    const unfit = async (r: Listed) => {
      const launch = await sdk.readLaunch(chain({ roster: 3n, rounds: [r] }), REGISTRY, SHOAL, TOKEN)
      expect(launch?.candidate).toBeNull()
      return launch?.unfit
    }
    expect(await unfit({ invited: 1, invitations: 12, root: 777n })).toMatchObject({ round: { id: 1n }, why: expect.stringContaining('must invite no wallet by address') })
    expect(await unfit({})).toMatchObject({ why: expect.stringContaining('this round has none') })
    expect(await unfit({ invitations: 13, root: 888n })).toMatchObject({ why: expect.stringContaining('every code the roster has now') })
    expect(await unfit({ invitations: 8, root: 555n })).toMatchObject({ why: expect.stringContaining('earlier moment') })
    // The newest round is unfit and an older one carries the roster: the older one can be named.
    const both = await sdk.readLaunch(
      chain({
        roster: 3n,
        rounds: [
          { invitations: 12, root: 777n },
          { invitations: 13, root: 888n },
        ],
      }),
      REGISTRY,
      SHOAL,
      TOKEN,
    )
    expect(both?.candidate?.id).toBe(1n)
    expect(both?.unfit?.round.id).toBe(2n)
  })

  it('asks nothing of the list where the token is bound to no roster', async () => {
    const free = await sdk.readLaunch(chain({ rounds: [{ invited: 3, invitations: 13, root: 888n }] }), REGISTRY, SHOAL, TOKEN)
    expect(free?.candidate?.id).toBe(1n)
    expect(free?.unfit).toBeNull()
    const before = await sdk.readLaunch(chain({ tag: sdk.SEALED_OPENING_TAG_BEFORE_ROSTERS, rounds: [{ invited: 3 }] }), REGISTRY, SHOAL, TOKEN)
    expect(before?.candidate?.id).toBe(1n)
    expect(
      await sdk.readRosterRuleBroken(
        {} as PublicClient,
        SHOAL,
        { roster: 0n, rosters: null },
        { id: 1n, invited: 3, invitations: 0, maxPerWallet: 3, maxTickets: 100, commitEnd: NOW },
      ),
    ).toBeNull()
  })
})

describe('a held claim whose sending failed', () => {
  const to = getAddress('0x00000000000000000000000000000000000000aa')
  const req = { round: '7', to, proof: { nullifier: '5' } } as unknown as sdk.RelayRequest
  const ctx = (paidTo: Address, calls: unknown[] = []) => ({
    shoal: zeroAddress,
    publicClient: { readContract: async (c: { args: unknown[] }) => (calls.push(c.args), paidTo) } as unknown as PublicClient,
  })

  it('is tried again after a failure of the network, a few times at most', async () => {
    const calls: unknown[] = []
    expect(await sdk.afterFailure(ctx(zeroAddress, calls), req, new Error('socket hang up'), 1)).toBe('again')
    expect(calls).toEqual([[7n, 5n]])
    expect(await sdk.afterFailure(ctx(zeroAddress), req, new Error('socket hang up'), 3)).toBe('again')
    expect(await sdk.afterFailure(ctx(zeroAddress), req, new Error('socket hang up'), 4)).toBe('dropped')
  })

  it('counts as sent when the chain already paid the address it names', async () => {
    expect(await sdk.afterFailure(ctx(to), req, new Error('timeout'), 1)).toBe('sent')
    expect(await sdk.afterFailure(ctx(to), req, new sdk.RelayRefused('The contract refuses: TicketAlreadySpent.'), 2)).toBe('sent')
    // Paid to another address, it was somebody else's claim.
    expect(await sdk.afterFailure(ctx(getAddress('0x00000000000000000000000000000000000000bb')), req, new sdk.RelayRefused('The contract refuses: TicketAlreadySpent.'), 2)).toBe(
      'dropped',
    )
  })

  it('is dropped at once when the relayer refuses it', async () => {
    const calls: unknown[] = []
    expect(await sdk.afterFailure(ctx(to, calls), req, new sdk.RelayRefused('The fee is below what this relayer asks.'), 1)).toBe('dropped')
    expect(await sdk.afterFailure(ctx(to, calls), req, new sdk.RelayRefused('The contract refuses: TicketAlreadySpent.'), 1)).toBe('dropped')
    expect(calls).toEqual([])
  })
})

describe('the price a relayed transaction is sent at', () => {
  it('is what the node asks when that is above the floor', () => {
    expect(sdk.sendPrice(3_000_000_000n)).toBe(3_000_000_000n)
  })
  it('is the floor when the node answers nothing or less than the floor', () => {
    expect(sdk.sendPrice(0n)).toBe(sdk.MIN_SEND_PRICE)
    expect(sdk.sendPrice(1n)).toBe(sdk.MIN_SEND_PRICE)
    expect(sdk.sendPrice(0n, 5n)).toBe(5n)
  })
})
