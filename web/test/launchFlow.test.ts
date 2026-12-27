import { describe, expect, it } from 'vitest'
import { confirmations, limitFrom, readTerms, runLaunch, saleFits, stepsLeft, STEPS, type Address, type RoundTerms, type Senders } from '../src/lib/launchFlow'

const TOKEN: Address = '0x00000000000000000000000000000000000000aa'
const fresh = { token: null, round: null, named: false }

/// Senders that note what they were asked for, and fail at the step named.
function senders(failAt?: string): { send: Senders; calls: string[] } {
  const calls: string[] = []
  const step = async <T>(name: string, value: T): Promise<T> => {
    calls.push(name)
    if (name.startsWith(failAt ?? '-')) throw new Error(`declined ${name}`)
    return value
  }
  return {
    calls,
    send: {
      create: () => step('create', { hash: '0xc', token: TOKEN }),
      round: (token) => step(`round ${token}`, { hash: '0xr', id: 7n }),
      name: (token, round) => step(`name ${token} ${round}`, '0xn'),
    },
  }
}

describe('the steps of a sealed launch', () => {
  it('lists what is left from what the chain shows', () => {
    expect(stepsLeft(fresh)).toEqual(['create', 'round', 'name'])
    expect(stepsLeft({ token: TOKEN, round: null, named: false })).toEqual(['round', 'name'])
    expect(stepsLeft({ token: TOKEN, round: 7n, named: false })).toEqual(['name'])
    expect(stepsLeft({ token: TOKEN, round: 7n, named: true })).toEqual([])
    expect(STEPS).toEqual(['create', 'round', 'name'])
  })

  it('sends all three in order from one call, each with what the one before made', async () => {
    const { send, calls } = senders()
    const heard: string[] = []
    const out = await runLaunch(fresh, send, (step, state, hash) => heard.push(`${step} ${state}${hash ? ` ${hash}` : ''}`))
    expect(calls).toEqual(['create', `round ${TOKEN}`, `name ${TOKEN} 7`])
    expect(out).toEqual({ token: TOKEN, round: 7n, named: true, sent: { create: '0xc', round: '0xr', name: '0xn' } })
    expect(heard).toEqual(['create start', 'create done 0xc', 'round start', 'round done 0xr', 'name start', 'name done 0xn'])
  })

  it('stops at a declined creation with nothing sent', async () => {
    const { send, calls } = senders('create')
    const out = await runLaunch(fresh, send)
    expect(calls).toEqual(['create'])
    expect(out.failed).toBe('create')
    expect((out.error as Error).message).toBe('declined create')
    expect(out).toMatchObject({ token: null, round: null, named: false, sent: {} })
  })

  it('stops at a declined round and keeps the token', async () => {
    const { send, calls } = senders('round')
    const heard: string[] = []
    const out = await runLaunch(fresh, send, (step, state) => heard.push(`${step} ${state}`))
    expect(calls).toEqual(['create', `round ${TOKEN}`])
    expect(out).toMatchObject({ token: TOKEN, round: null, named: false, failed: 'round', sent: { create: '0xc' } })
    expect(heard).toEqual(['create start', 'create done', 'round start'])
    // What is left is then the round and its naming, and a second run sends only those.
    expect(stepsLeft(out)).toEqual(['round', 'name'])
    const again = senders()
    const done = await runLaunch({ token: out.token, round: out.round, named: out.named }, again.send)
    expect(again.calls).toEqual([`round ${TOKEN}`, `name ${TOKEN} 7`])
    expect(done).toEqual({ token: TOKEN, round: 7n, named: true, sent: { round: '0xr', name: '0xn' } })
  })

  it('stops at a declined naming and keeps the round', async () => {
    const { send } = senders('name')
    const out = await runLaunch(fresh, send)
    expect(out).toMatchObject({ token: TOKEN, round: 7n, named: false, failed: 'name', sent: { create: '0xc', round: '0xr' } })
    const again = senders()
    const done = await runLaunch({ token: TOKEN, round: 7n, named: false }, again.send)
    expect(again.calls).toEqual([`name ${TOKEN} 7`])
    expect(done.named).toBe(true)
    expect(done.failed).toBeUndefined()
  })

  it('sends nothing for a launch that is already named', async () => {
    const { send, calls } = senders()
    const out = await runLaunch({ token: TOKEN, round: 7n, named: true }, send)
    expect(calls).toEqual([])
    expect(out).toEqual({ token: TOKEN, round: 7n, named: true, sent: {} })
  })
})

describe('what is checked before the first transaction', () => {
  it('holds the sale and the hour for the buy inside the sealed time', () => {
    expect(saleFits(900, 86400)).toBe(true)
    expect(saleFits(21600, 86400)).toBe(true)
    expect(saleFits(86400, 86400)).toBe(false)
    expect(saleFits(82800, 86400)).toBe(false)
    expect(saleFits(86400, 259200)).toBe(true)
    expect(saleFits(259200, 259200)).toBe(false)
    expect(saleFits(259200, Infinity)).toBe(true)
  })

  it('counts how often the wallet asks', () => {
    expect(confirmations(['create', 'round', 'name'])).toBe(3)
    expect(confirmations(['round', 'name'])).toBe(2)
    expect(confirmations(['name'])).toBe(1)
    expect(confirmations([])).toBe(0)
    // A wallet that is the signer itself also signs the creation.
    expect(confirmations(['create', 'round', 'name'], { signsCreation: true })).toBe(4)
    expect(confirmations(['round', 'name'], { signsCreation: true })).toBe(2)
    // A list longer than one transaction holds is sent in more.
    expect(confirmations(['round', 'name'], { invited: 300, perInviteCall: 300 })).toBe(2)
    expect(confirmations(['round', 'name'], { invited: 301, perInviteCall: 300 })).toBe(3)
    expect(confirmations(['round', 'name'], { invited: 901, perInviteCall: 300, codes: 70, perCodeCall: 32 })).toBe(2 + 3 + 2)
    expect(confirmations(['name'], { invited: 901, perInviteCall: 300 })).toBe(1)
    // A roster's codes are the round's private invitations, a hundred to a transaction: the round's own carries the first hundred.
    expect(confirmations(['create', 'round', 'name'], { invited: 0, perInviteCall: 300, codes: 12, perCodeCall: 100 })).toBe(3)
    expect(confirmations(['create', 'round', 'name'], { invited: 0, perInviteCall: 300, codes: 100, perCodeCall: 100 })).toBe(3)
    expect(confirmations(['create', 'round', 'name'], { invited: 0, perInviteCall: 300, codes: 101, perCodeCall: 100 })).toBe(4)
    expect(confirmations(['create', 'round', 'name'], { invited: 0, perInviteCall: 300, codes: 250, perCodeCall: 100 })).toBe(5)
    expect(confirmations(['round', 'name'], { codes: 4095, perCodeCall: 100 })).toBe(2 + 40)
  })

  it('takes the price limit from the quote unless one was typed', () => {
    expect(limitFrom(1000n, 10, null)).toBe(900n)
    expect(limitFrom(1000n, 2, null)).toBe(980n)
    expect(limitFrom(1000n, 10, 1234n)).toBe(1234n)
    expect(limitFrom(null, 10, 55n)).toBe(55n)
    expect(limitFrom(null, 10, null)).toBeNull()
    expect(limitFrom(1000n, 10, 0n)).toBeNull()
    expect(limitFrom(1n, 10, null)).toBeNull()
  })
})

describe('the terms kept for a launch that stopped part-way', () => {
  const terms: RoundTerms = {
    size: '2000000000000000',
    minTickets: 30,
    maxTickets: 100,
    sale: 900,
    maxPerWallet: 3,
    minWallets: 10,
    claimDelay: 3600,
    parts: 2,
    partInterval: 3600,
    slip: 10,
    limitText: '',
    invited: [],
    invitations: [],
  }

  it('reads back what was stored', () => {
    expect(readTerms(JSON.stringify(terms))).toEqual(terms)
    const listed = { ...terms, invited: [TOKEN], invitations: ['12345'], runner: TOKEN, limitText: '1500.5' }
    expect(readTerms(JSON.stringify(listed))).toEqual(listed)
  })

  it('keeps the roster a launch is bound to, and no list beside it', () => {
    const bound = { ...terms, roster: 3 }
    expect(readTerms(JSON.stringify(bound))).toEqual(bound)
    expect(readTerms(JSON.stringify(terms))?.roster).toBeUndefined()
    for (const bad of [{ roster: 0 }, { roster: -1 }, { roster: 1.5 }, { roster: '3' }, { roster: null }, { roster: 3, invited: [TOKEN] }, { roster: 3, invitations: ['12345'] }])
      expect(readTerms(JSON.stringify({ ...terms, ...bad })), JSON.stringify(bad)).toBeNull()
  })

  it('reads nothing from what is missing or damaged', () => {
    expect(readTerms(null)).toBeNull()
    expect(readTerms('')).toBeNull()
    expect(readTerms('{')).toBeNull()
    expect(readTerms('null')).toBeNull()
    expect(readTerms('[]')).toBeNull()
    for (const bad of [
      { size: '0' },
      { size: 2 },
      { size: '-5' },
      { minTickets: '30' },
      { maxPerWallet: -1 },
      { sale: 1.5 },
      { parts: 0 },
      { slip: 100 },
      { invited: ['0x12'] },
      { invitations: [12345] },
      { invitations: ['0xabc'] },
      { runner: 'someone' },
      { limitText: 5 },
    ])
      expect(readTerms(JSON.stringify({ ...terms, ...bad })), JSON.stringify(bad)).toBeNull()
    const { minWallets: _, ...short } = terms
    expect(readTerms(JSON.stringify(short))).toBeNull()
  })
})
