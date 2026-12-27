import { useCallback, useEffect, useRef, useState } from 'react'
import { createPublicClient, http, type Address, type PublicClient } from 'viem'
import { network } from '../config'
import { readRound, readRoundCount, readTickets, readToken, type Round, type TokenInfo } from '../../../sdk/src/round'
import { chain, chainNow, publicClient, syncClock } from './chain'

/// The chain's time in seconds, ticking once a second.
export function useNow(): number {
  const [now, setNow] = useState(chainNow())
  useEffect(() => {
    void syncClock().then(() => setNow(chainNow()))
    const tick = window.setInterval(() => setNow(chainNow()), 1_000)
    const sync = window.setInterval(() => void syncClock().catch(() => undefined), 30_000)
    return () => {
      window.clearInterval(tick)
      window.clearInterval(sync)
    }
  }, [])
  return now
}

type Loaded<T> = { data: T | null; error: string | null; reload: () => void }

/// Loads with `load` now and again every `every` ms while the page is visible.
export function usePolled<T>(load: () => Promise<T>, every: number, deps: unknown[]): Loaded<T> {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const turn = useRef(0)
  const run = useCallback(() => {
    const mine = ++turn.current
    load().then(
      (d) => {
        if (mine !== turn.current) return
        setData(d)
        setError(null)
      },
      (e: Error) => {
        if (mine !== turn.current) return
        setError(e.message?.split('\n')[0] ?? 'The network did not answer.')
      },
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  useEffect(() => {
    setData(null)
    run()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') run()
    }, every)
    return () => {
      turn.current++
      window.clearInterval(timer)
    }
  }, [run, every])
  return { data, error, reload: run }
}

/// What a round's tickets are paid in, as shown: the native coin, or the token's quote asset.
export type Pay = { symbol: string; decimals: number }
export type RoundView = Round & { tokenInfo: TokenInfo; pay: Pay }

async function withToken(r: Round): Promise<RoundView> {
  const [tokenInfo, quote] = await Promise.all([readToken(publicClient, r.token), r.quote ? readToken(publicClient, r.quote) : null])
  return { ...r, tokenInfo, pay: quote ? { symbol: quote.symbol, decimals: quote.decimals } : { symbol: network.currency, decimals: 18 } }
}

/// A token is read once however many rounds are for it: rounds read side by side all wait for the same answer.
const tokenReads = new Map<string, Promise<TokenInfo>>()
function tokenOnce(client: PublicClient, token: Address): Promise<TokenInfo> {
  const key = token.toLowerCase()
  let read = tokenReads.get(key)
  if (!read) {
    read = readToken(client, token)
    tokenReads.set(key, read)
    read.catch(() => tokenReads.delete(key))
  }
  return read
}
async function withTokenOnce(client: PublicClient, r: Round): Promise<RoundView> {
  const [tokenInfo, quote] = await Promise.all([tokenOnce(client, r.token), r.quote ? tokenOnce(client, r.quote) : null])
  return { ...r, tokenInfo, pay: quote ? { symbol: quote.symbol, decimals: quote.decimals } : { symbol: network.currency, decimals: 18 } }
}

/// The list of rounds asks the node some sixty questions. Sent one by one a browser lets six through at a time, so
/// they go to the first node as one request; a node that refuses that is asked the plain way instead.
const listClient: PublicClient = createPublicClient({
  chain,
  transport: http(network.rpc[0], { timeout: 15_000, batch: { wait: 10, batchSize: 200 } }),
})

/// Every round, newest first, all read at once. `part` is handed the list as it grows.
async function loadRounds(client: PublicClient, part: (rounds: RoundView[]) => void): Promise<RoundView[]> {
  const count = Number(await readRoundCount(client, network.shoal))
  const got: RoundView[] = []
  await Promise.all(
    Array.from({ length: count }, async (_, i) => {
      got.push(await withTokenOnce(client, await readRound(client, network.shoal, BigInt(count - i))))
      got.sort((a, b) => Number(b.id - a.id))
      if (got.length < count) part([...got])
    }),
  )
  return got
}

/// The last list read in this tab, so that coming back to the page shows it at once while it is read again.
const KEPT = `shoal.rounds.${network.key}.${network.shoal.toLowerCase()}`
function kept(): RoundView[] | null {
  try {
    const text = window.sessionStorage.getItem(KEPT)
    return text ? (JSON.parse(text, (_, v) => (v && typeof v === 'object' && typeof v.$n === 'string' ? BigInt(v.$n) : v)) as RoundView[]) : null
  } catch {
    return null
  }
}
function keep(rounds: RoundView[]): void {
  try {
    window.sessionStorage.setItem(KEPT, JSON.stringify(rounds, (_, v) => (typeof v === 'bigint' ? { $n: v.toString() } : v)))
  } catch {
    // A browser that keeps nothing reads the list again next time.
  }
}

/// Every round. `partial` is true while the list on the page is still being read for the first time.
export function useRounds(): Loaded<RoundView[]> & { partial: boolean } {
  const [data, setData] = useState<RoundView[] | null>(kept)
  const [partial, setPartial] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const turn = useRef(0)
  const whole = useRef(data !== null)
  const run = useCallback(() => {
    const mine = ++turn.current
    // Rows are shown as they arrive only until a whole list has been shown once.
    const part = (rounds: RoundView[]) => {
      if (mine !== turn.current || whole.current) return
      setData(rounds)
      setPartial(true)
    }
    loadRounds(listClient, part)
      .catch(() => loadRounds(publicClient, part))
      .then(
        (rounds) => {
          if (mine !== turn.current) return
          whole.current = true
          setData(rounds)
          setPartial(false)
          setError(null)
          keep(rounds)
        },
        (e: Error) => {
          if (mine !== turn.current) return
          setError(e.message?.split('\n')[0] ?? 'The network did not answer.')
        },
      )
  }, [])
  useEffect(() => {
    run()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') run()
    }, 6_000)
    return () => {
      turn.current++
      window.clearInterval(timer)
    }
  }, [run])
  return { data, error, reload: run, partial }
}

export function useRound(id: bigint): Loaded<{ round: RoundView; tickets: bigint[] }> {
  return usePolled(
    async () => {
      const [round, tickets] = await Promise.all([readRound(publicClient, network.shoal, id), readTickets(publicClient, network.shoal, id)])
      return { round: await withToken(round), tickets }
    },
    5_000,
    [id],
  )
}

/// The state a round is in at `now`, without waiting for the next read.
export function liveState(r: Round, now: number): Round['state'] {
  if (r.state === 'None' || r.bought) return r.state
  if (now < Number(r.commitEnd)) return 'Open'
  if (r.tickets < r.minTickets || r.wallets < r.minWallets) return 'Failed'
  if (now < Number(r.executeEnd)) return 'Ready'
  return 'Failed'
}
