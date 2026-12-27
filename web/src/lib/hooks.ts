import { useCallback, useEffect, useRef, useState } from 'react'
import { network } from '../config'
import { readRound, readRounds, readTickets, readToken, type Round, type TokenInfo } from '../../../sdk/src/round'
import { chainNow, publicClient, syncClock } from './chain'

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

export function useRounds(): Loaded<RoundView[]> {
  return usePolled(async () => Promise.all((await readRounds(publicClient, network.shoal)).map(withToken)), 6_000, [])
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
