import { useEffect, useRef, useState } from 'react'
import { erc20Abi, parseEther, type Address, type Hex, type WalletClient } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import * as actions from '../../../sdk/src/actions'
import { auditRound } from '../../../sdk/src/audit'
import { ACTION_CLAIM } from '../../../sdk/src/constants'
import { findTickets, nextCommitments, vaultFromSignature, vaultMessage } from '../../../sdk/src/keys'
import { estimateBuy } from '../../../sdk/src/openfour'
import { proveSpend } from '../../../sdk/src/proof'
import { relayRequest } from '../../../sdk/src/relay'
import { readRound, readTickets, readToken } from '../../../sdk/src/round'
import { Term } from '../components/Term'
import { Addr, Busy, Tx } from '../components/ui'
import { ARTIFACTS, network } from '../config'
import { publicClient } from '../lib/chain'
import { amount, reason } from '../lib/format'
import { getRelayer } from '../lib/relayer'
import { demoWallet } from '../lib/wallet'

/// `part` is how much of a step that is under way has been done, from 0 to 1, where that is known.
type Step = { title: string; state: 'wait' | 'now' | 'done' | 'fail'; detail?: string; hashes: string[]; part?: number }
type Row = { payer: Address; tickets: number }
type Result = { round: bigint; symbol: string; payers: Row[]; receivers: Address[]; share: string }

const titles = [
  'Open a round',
  'Three wallets take tickets',
  'The sale closes',
  'One buy through OpenFour',
  'Each ticket claims to a new address, through the relayer',
  'Check the round',
]
const COUNTS = [2, 1, 2]
const SIZE = parseEther('0.0005')
const WINDOW = 50
// What a demo wallet needs beside its tickets, for the gas of opening, buying tickets and the buy.
const GAS_ROOM = parseEther('0.0004')
const TOTAL = COUNTS.reduce((a, b) => a + b, 0)
/// About how many seconds each step takes, for the bar that shows how far the whole run has come.
const SECONDS = [12, 14, 36, 6, 28, 4]
const ALL_SECONDS = SECONDS.reduce((a, b) => a + b, 0)

/// A ticket size, in the native coin, that a round with real money might use.
const REAL_SIZE = 10n ** 17n
/// Why the gift takes so much of a claim here, and what the relayer would keep at a realistic ticket size.
function atRealSize(feeBps: number, gift: bigint): string {
  return `The gift is a fixed amount of coin, so it weighs on this demo's ticket of ${amount(SIZE)} ${network.currency}; with a ticket of ${amount(REAL_SIZE)} ${network.currency} the relayer would keep about ${percent((gift * 125n) / 100n + (REAL_SIZE * BigInt(feeBps)) / 10_000n, REAL_SIZE)}.`
}
/// A part of a whole in percent, to one decimal: "6.2%".
function percent(part: bigint, whole: bigint): string {
  return whole === 0n ? '0%' : `${(Number((part * 1_000n + whole / 2n) / whole) / 10).toFixed(1).replace(/\.0$/, '')}%`
}

/// A wallet whose next transaction number is ahead of what the chain has taken has one waiting. If it still waits a few
/// seconds later it is stuck, and an empty transaction with the same number and a higher fee takes its place.
async function clearTheWay(wallet: WalletClient): Promise<void> {
  const address = wallet.account!.address
  const count = (blockTag: 'latest' | 'pending') => publicClient.getTransactionCount({ address, blockTag })
  for (let tries = 0; tries < 4; tries++) {
    const taken = await count('latest')
    if ((await count('pending')) <= taken) return
    await new Promise((r) => setTimeout(r, 6_000))
    if ((await count('latest')) !== taken) continue
    const price = (await publicClient.getGasPrice()) * 3n
    const hash = await wallet.sendTransaction({
      account: wallet.account!,
      chain: wallet.chain,
      to: address,
      value: 0n,
      nonce: taken,
      gas: 21_000n,
      maxFeePerGas: price,
      maxPriorityFeePerGas: price,
    })
    await publicClient.waitForTransactionReceipt({ hash, timeout: 30_000 })
  }
}

export function DemoPage() {
  const [steps, setSteps] = useState<Step[]>(titles.map((title) => ({ title, state: 'wait', hashes: [] })))
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<Result | null>(null)
  const [error, setError] = useState<string | null>(null)
  // While the run waits for the sale to close: when it closes by this browser's clock, and the seconds left, counted here once a second.
  const [closesAt, setClosesAt] = useState<number | null>(null)
  const [secondsLeft, setSecondsLeft] = useState(0)
  useEffect(() => {
    if (closesAt === null) return
    const tick = () => setSecondsLeft(Math.max(0, Math.ceil((closesAt - Date.now()) / 1000)))
    tick()
    const timer = window.setInterval(tick, 1_000)
    return () => window.clearInterval(timer)
  }, [closesAt])
  const alive = useRef(true)
  // A run stops writing to the page once the page is left.
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  if (!network.test || !network.demo) {
    return (
      <div className="card center stack">
        <h2>The live demo runs on a test network</h2>
        <p className="muted">This build is for {network.name}, where coin is real, so the page carries no demo wallets.</p>
      </div>
    )
  }
  const demo = network.demo
  const token = network.tokens[0]?.address

  const set = (i: number, patch: Partial<Step>) => setSteps((all) => all.map((s, j) => (j === i ? { ...s, ...patch } : s)))
  const add = (i: number, hash: string) => setSteps((all) => all.map((s, j) => (j === i ? { ...s, hashes: [...s.hashes, hash] } : s)))

  /// What the relayer says it charges, known before the run; and the exact fee of this run once its round has bought.
  const [terms, setTerms] = useState<{ feeBps: number; gift: bigint } | null>(null)
  const [fee, setFee] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    getRelayer()
      ?.info()
      .then(
        (i) => live && setTerms({ feeBps: i.feeBps, gift: BigInt(i.gift) }),
        () => undefined,
      )
    return () => {
      live = false
    }
  }, [])

  const run = async () => {
    if (!token) return
    alive.current = true
    setRunning(true)
    setResult(null)
    setError(null)
    setFee(null)
    setSteps(titles.map((title) => ({ title, state: 'wait', hashes: [] })))
    let at = 0
    try {
      const wallets = demo.wallets.slice(0, 3).map((k: Hex) => demoWallet(k))
      const ctx = (i: number) => ({ publicClient, wallet: wallets[i]!, shoal: network.shoal })
      const info = await readToken(publicClient, token)

      // The demo wallets are shared by everyone who opens this page, and every run spends a little of their test coin.
      const funds = await Promise.all(wallets.map((w) => publicClient.getBalance({ address: w.account!.address })))
      const short = funds.findIndex((held, i) => held < SIZE * BigInt(COUNTS[i]!) + GAS_ROOM)
      if (short >= 0) {
        throw new Error(
          `The shared demo wallets are out of test coin (wallet ${short + 1} holds ${amount(funds[short]!)} ${network.currency}). ` +
            'Nothing is wrong with the contract: connect a wallet of your own and open a round by hand, or see the rounds already run on this network.',
        )
      }

      // The wallets are shared, so an earlier run can leave a transaction that the network never took: every later one of that wallet would wait behind it.
      set(0, { state: 'now', detail: 'Checking the shared wallets…' })
      await Promise.all(wallets.map((w) => clearTheWay(w)))
      if (!alive.current) return

      // 1. A round.
      set(0, { state: 'now', detail: 'Asking OpenFour for its price…' })
      const total = COUNTS.reduce((a, b) => a + b, 0)
      const price = await estimateBuy(publicClient, network.registry, token, SIZE * BigInt(total), network.shoal)
      if (!price) throw new Error('OpenFour gives no price for this token right now.')
      const limit = ((price / BigInt(total)) * 80n) / 100n
      const now = (await publicClient.getBlock()).timestamp
      const commitEnd = now + BigInt(WINDOW)
      const made = await actions.createRound(ctx(0), {
        token,
        ticketSize: SIZE,
        minTokensPerTicket: limit,
        minTickets: 2,
        maxTickets: 50,
        commitEnd,
        executeEnd: commitEnd + 3600n,
        // The buy is made only if all three wallets took part.
        maxPerWallet: 2,
        minWallets: 3,
      })
      const id = made.id
      add(0, made.hash)
      set(0, {
        state: 'done',
        detail: `Round ${id} for ${info.symbol}: tickets of ${amount(SIZE)} ${network.currency}, sold for ${WINDOW} seconds, at least ${amount(limit, info.decimals)} ${info.symbol} per ticket.`,
      })

      // 2. Tickets.
      at = 1
      set(1, { state: 'now' })
      const vaults = await Promise.all(
        wallets.map(async (w) =>
          vaultFromSignature(await w.signMessage({ account: w.account!, message: vaultMessage(network.chainId, network.shoal) }), network.chainId, network.shoal),
        ),
      )
      for (let i = 0; i < 3; i++) {
        const tickets = await readTickets(publicClient, network.shoal, id)
        add(1, await actions.buyTickets(ctx(i), id, nextCommitments(vaults[i]!, id, tickets, COUNTS[i]!), SIZE))
        set(1, { detail: `${COUNTS.slice(0, i + 1).reduce((a, b) => a + b, 0)} of ${total} tickets taken.`, part: (i + 1) / 3 })
      }
      set(1, { state: 'done', detail: `Wallets paid for ${COUNTS.join(', ')} tickets. That much is public.` })

      // 3. The close.
      at = 2
      set(2, { state: 'now', detail: 'Nothing happens until the sale closes: tickets could still be taken.' })
      for (let first = true; ; first = false) {
        const left = Number(commitEnd) - Number((await publicClient.getBlock()).timestamp)
        if (left < 0) break
        // The chain's clock says how long is left; the seconds in between are counted here.
        if (first) setClosesAt(Date.now() + (left + 1) * 1_000)
        await new Promise((r) => setTimeout(r, 1_000))
        if (!alive.current) return
      }
      setClosesAt(null)
      set(2, { state: 'done', detail: 'No more tickets can be taken.' })

      // 4. The buy.
      at = 3
      set(3, { state: 'now' })
      add(3, await actions.execute(ctx(2), id))
      const round = await readRound(publicClient, network.shoal, id)
      set(3, { state: 'done', detail: `Every ticket got ${amount(round.tokensPerTicket, info.decimals)} ${info.symbol}. One price for all ${total}.` })

      // 5. Claims.
      at = 4
      set(4, { state: 'now' })
      const relayer = getRelayer()
      if (!relayer) throw new Error('No relayer is set up.')
      const rinfo = await relayer.info()
      const quote = await relayer.quote(round, 'claim', true)
      const plain = await relayer.quote(round, 'claim', false)
      // What the relayer keeps, said before the first claim is made.
      const feeLine =
        `The relayer keeps ${amount(quote.fee, info.decimals)} ${info.symbol} of each claim, ${percent(quote.fee, round.tokensPerTicket)} of it: ` +
        `${percent(plain.fee, round.tokensPerTicket)} as its fee` +
        (quote.gift > 0n
          ? ` and ${percent(quote.fee - plain.fee, round.tokensPerTicket)} for the ${amount(quote.gift)} ${network.currency} it adds to each new address. ${atRealSize(rinfo.feeBps, quote.gift)}`
          : '.')
      setFee(feeLine)
      const tickets = await readTickets(publicClient, network.shoal, id)
      const receivers: Address[] = []
      let n = 0
      for (let i = 0; i < 3; i++) {
        for (const t of findTickets(vaults[i]!, id, tickets)) {
          n++
          set(4, { detail: `Making proof ${n} of ${total} in this browser…`, part: (n - 1) / total })
          const to = privateKeyToAccount(generatePrivateKey()).address
          const proof = await proveSpend(
            t.identity,
            tickets,
            { chainId: network.chainId, shoal: network.shoal, round: id, action: ACTION_CLAIM, to, relayer: rinfo.relayer, ...quote },
            ARTIFACTS,
          )
          set(4, { detail: `Sending claim ${n} of ${total} through the relayer…` })
          add(4, await relayer.send(relayRequest(network.chainId, network.shoal, id, 'claim', to, rinfo.relayer, quote, proof)))
          receivers.push(to)
          if (!alive.current) return
        }
      }
      const held = await Promise.all(receivers.map((a) => publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [a] })))
      if (!held.every((h) => h === round.tokensPerTicket - quote.fee)) throw new Error('A new address does not hold what it should.')
      const coin = await Promise.all(receivers.map((a) => publicClient.getBalance({ address: a })))
      if (!coin.every((c) => c >= quote.gift)) throw new Error('A new address did not get its coin for fees.')
      set(4, {
        state: 'done',
        detail:
          `${total} new addresses hold ${amount(round.tokensPerTicket - quote.fee, info.decimals)} ${info.symbol} each` +
          (quote.gift > 0n ? ` and ${amount(quote.gift)} ${network.currency} for network fees, which the relayer added and was paid for in ${info.symbol}.` : '.') +
          ` None of them was ever funded by a wallet that paid. ${feeLine}`,
      })

      // 6. The audit.
      at = 5
      set(5, { state: 'now' })
      const { checks } = await auditRound(publicClient, network.shoal, id)
      const bad = checks.filter((c) => !c.ok)
      if (bad.length > 0) throw new Error(`The check "${bad[0]!.name}" failed.`)
      set(5, { state: 'done', detail: `All ${checks.length} checks passed, in this browser.` })

      setResult({
        round: id,
        symbol: info.symbol,
        payers: wallets.map((w, i) => ({ payer: w.account!.address, tickets: COUNTS[i]! })),
        receivers,
        share: amount(round.tokensPerTicket - quote.fee, info.decimals),
      })
    } catch (e) {
      set(at, { state: 'fail', detail: reason(e) })
      setError(reason(e))
    } finally {
      setClosesAt(null)
      setRunning(false)
    }
  }
  const waiting = closesAt !== null && steps[2]!.state === 'now'
  // How far the whole run has come: the steps done, and the known part of the one under way.
  const progress =
    steps.reduce(
      (sum, st, i) =>
        sum + SECONDS[i]! * (st.state === 'done' ? 1 : st.state === 'now' ? (i === 2 && waiting ? Math.min(1, Math.max(0, 1 - secondsLeft / WINDOW)) : (st.part ?? 0)) : 0),
      0,
    ) / ALL_SECONDS

  return (
    <div className="stack-l">
      <div>
        <h2>Watch a whole round, live</h2>
        <p className="muted" style={{ maxWidth: 760, marginTop: 8 }}>
          One button runs a real <Term word="round" /> on {network.name} with three demo wallets: <Term word="ticket">tickets</Term>, one buy through OpenFour, private claims, the
          check. About a minute and a half.
        </p>
      </div>
      <div className="grid-2">
        <div className="card stack">
          <button type="button" className="btn primary big" onClick={() => void run()} disabled={running || !token} data-testid="demo-run">
            <Busy busy={running}>{running ? 'Running…' : result || error ? 'Run it again' : 'Run the round'}</Busy>
          </button>
          {!token && <div className="note warn">No OpenFour token is set for this network.</div>}
          {(running || result) && (
            <div
              className="bar thin"
              role="progressbar"
              aria-label="How far the whole run has come"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(progress * 100)}
              data-testid="demo-progress"
            >
              <i className="slow" style={{ width: `${Math.round(progress * 1000) / 10}%` }} />
            </div>
          )}
          {terms && (
            <details className="more" style={{ borderTop: 0, paddingTop: 0 }} data-testid="demo-fee-fold">
              <summary>What the relayer charges in this demo</summary>
              <p className="hint" style={{ marginTop: 10 }} data-testid="demo-fee">
                {fee ??
                  `Each claim goes through the relayer. Its own fee is ${terms.feeBps / 100}% of the claim${
                    terms.gift > 0n
                      ? `, and it adds ${amount(terms.gift)} ${network.currency} to each new address for network fees, paid for in tokens: about ${percent((terms.gift * 125n) / 100n + (SIZE * BigInt(terms.feeBps)) / 10_000n, SIZE)} of each claim in all. ${atRealSize(terms.feeBps, terms.gift)}`
                      : '.'
                  } The contract never lets a relayer take more than 10%.`}
              </p>
            </details>
          )}
          <ol className="timeline" data-testid="demo-steps">
            {steps.map((s, i) => (
              <li key={s.title} className={s.state === 'wait' ? '' : s.state} data-testid={`demo-step-${i}`} data-state={s.state}>
                <i />
                <b>{s.title}</b>
                {s.detail && <p>{s.detail}</p>}
                {i === 2 && waiting && (
                  <p className="countdown" data-testid="demo-countdown" role="timer" aria-live="off">
                    <b>{secondsLeft}</b> second{secondsLeft === 1 ? '' : 's'} until the sale closes
                  </p>
                )}
                {s.hashes.length > 0 && (
                  <p className="row" style={{ gap: 10 }}>
                    {s.hashes.map((h, j) => (
                      <Tx key={h} hash={h} label={s.hashes.length > 1 ? `tx ${j + 1}` : 'transaction'} />
                    ))}
                  </p>
                )}
              </li>
            ))}
          </ol>
          {error && <div className="note bad">The run stopped: {error} The demo wallets are shared; if someone else is running it right now, try again in a moment.</div>}
        </div>

        <div className="stack-l">
          {result ? (
            <div className="card stack" data-testid="demo-result">
              <h3>What an observer has now</h3>
              <div className="grid-form">
                <div>
                  <div className="label">Wallets that paid</div>
                  <ul className="list">
                    {result.payers.map((p) => (
                      <li key={p.payer}>
                        <span className="grow">
                          <Addr address={p.payer} />
                        </span>
                        <span className="muted small">
                          {p.tickets} ticket{p.tickets === 1 ? '' : 's'}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
                <div>
                  <div className="label">Addresses that hold {result.symbol}</div>
                  <ul className="list">
                    {result.receivers.map((r) => (
                      <li key={r}>
                        <span className="grow">
                          <Addr address={r} />
                        </span>
                        <span className="muted small num">{result.share}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
              <div className="note good">
                Two lists, and nothing on chain that joins a line on the left to a line on the right. Every claim was sent by the relayer and every proof says only "one of the{' '}
                {TOTAL} tickets".
              </div>
              <p className="muted small" style={{ margin: 0 }}>
                A demo this small hides little: with three wallets and {TOTAL} tickets, a guess from the ticket counts alone is right two times in five. On a round of 24 wallets it
                is right about one time in sixteen.
              </p>
              <a className="btn" href={`#/round/${result.round}`}>
                Open round {result.round.toString()}
              </a>
            </div>
          ) : (
            <div className="card stack">
              <h3>What you will see</h3>
              <p className="muted">At the end, two lists side by side: the wallets that paid, and the addresses that hold the tokens. Nothing joins them.</p>
            </div>
          )}
          <div className="card stack">
            <h3>What is real here and what is not</h3>
            <ul className="stack muted small" style={{ margin: 0, paddingLeft: 18 }}>
              <li>Real: the contract, the proofs, the transactions and the OpenFour buy, on a test network whose coin has no value.</li>
              <li>Not real: the three paying wallets, whose keys are published in this page so that nobody needs a wallet to watch.</li>
              <li>
                <Term word="relayer">The relayer</Term>{' '}
                {network.relayerUrl
                  ? 'is a separate service, on a test key that is not in this page.'
                  : 'runs inside this page here, with a published test key; on a network with real coin it is a separate service.'}
              </li>
            </ul>
          </div>
        </div>
      </div>
    </div>
  )
}
