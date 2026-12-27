import { Term, WORDS, type Word } from '../components/Term'
import { network } from '../config'

/// Who could be watching, and what each sees of every fact: "Sees" is public by design, anything else stays with the holder.
const WATCHERS = ['Anyone watching the chain', 'The relayer', "The round's opener"]
const FACTS: [string, string, string, string][] = [
  ['That a wallet paid for tickets, and how many', 'Sees', 'Sees', 'Sees'],
  ['The buy, its price, the share per ticket', 'Sees', 'Sees', 'Sees'],
  ['That an address received a share', 'Sees', 'Sees', 'Sees'],
  ['Which ticket a claim used', 'Cannot', 'Cannot', 'Cannot'],
  [
    'Which paying wallet is behind a receiving address',
    "A guess among the round's tickets",
    'A guess, unless it also learns the internet address the wallet paid from',
    'A guess; by elimination if it holds the other tickets',
  ],
  ['The internet address a claim was sent from', 'Cannot', 'Sees', 'Cannot'],
  ['Which receiving addresses were named in one sitting, and so belong to one holder', 'Cannot', 'Sees', 'Cannot'],
]

export function How() {
  return (
    <div className="stack-l" style={{ maxWidth: 880, margin: '0 auto' }}>
      <div>
        <h2>How Shoal works</h2>
        <p className="muted" style={{ marginTop: 8 }}>
          Buying a token in public tells everyone that you are about to buy, and which wallet now holds what. Shoal takes away both: one small contract on BNB Chain, with no owner,
          that buys through OpenFour.
        </p>
      </div>

      <div className="card stack">
        <h3>
          The <Term word="round" />
        </h3>
        <div className="steps stack">
          <div className="step">
            <b>
              <Term word="ticket">Tickets</Term>.
            </b>
            <p>
              A round is opened for one OpenFour token, with a ticket size, a closing time and a price limit. Every ticket costs the same and belongs to a key made in your browser.
            </p>
          </div>
          <div className="step">
            <b>One buy.</b>
            <p>
              After the close, anyone can press the button and the whole pot buys once: the same number of tokens for every ticket. If OpenFour cannot give the price limit, the buy
              is not made and every ticket is paid back in full.
            </p>
          </div>
          <div className="step">
            <b>Claims.</b>
            <p>
              A zero-knowledge proof says "I hold one of this round's tickets, and it has not been used", without saying which. The contract pays the address the proof names. A{' '}
              <Term word="relayer" /> can send it, so the wallet that paid never appears next to the one that receives.
            </p>
          </div>
        </div>
      </div>

      <div className="card stack">
        <h3>
          The <Term word="sealed" /> launch
        </h3>
        <p className="muted">
          A token created on OpenFour with Shoal's module, <code>SealedOpening</code>, cannot be bought or sold by anyone, its creator included, until the one round its creator
          named has made the first buy. The choice is made once and cannot be changed. If that round never buys, the token opens to everyone when the sealed time runs out.
        </p>
        <p className="muted" data-testid="how-rosters">
          The list of a launch's first buyers need not be the launcher's own. A <a href="#/rosters">roster</a> is a public list of invitation codes kept by one address, which only
          grows. A sealed token can be bound to one when it is created, for good, if its creator does not keep it: its opening round must then carry exactly the roster's codes and
          no wallet by address, and the token refuses the round's buy if the creator adds anyone afterwards. Members take tickets with a proof that they hold one of the codes, each
          from one wallet, and the chain does not learn which member paid.
        </p>
        <p className="small muted">
          <a href="#/launch">Start a sealed launch</a>
          {network.launchRound !== undefined && (
            <>
              {' · '}
              <a href={`#/round/${network.launchRound}`}>Round {network.launchRound}</a> on {network.name} was run this way, with the author's own test wallets.
            </>
          )}
        </p>
      </div>

      <div className="card stack">
        <h3>What stays private, and from whom</h3>
        <table className="see stacks" data-testid="how-table">
          <thead>
            <tr>
              <th>Fact</th>
              {WATCHERS.map((w) => (
                <th key={w}>{w === WATCHERS[2] ? <Term word="opener">{w}</Term> : w}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {FACTS.map(([fact, ...cells]) => (
              <tr key={fact}>
                <td>{fact}</td>
                {cells.map((cell, i) => (
                  <td key={WATCHERS[i]} className={cell === 'Sees' ? 'shown' : 'kept'} data-label={WATCHERS[i]}>
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="small muted">Green is what stays with the holder; what is public is public by design.</p>
        <p className="small muted">The opener of a round only set its terms. It holds no key, gets no fee and cannot touch the money; nor can whoever presses the buy button.</p>
      </div>

      <div className="card stack">
        <h3>What can still give you away</h3>
        <ul className="stack muted" style={{ margin: 0, paddingLeft: 20 }}>
          <li>
            <b style={{ color: 'var(--text)' }}>A small round.</b> You hide among the round's tickets. If one wallet bought nine of ten, nine of ten claims are its. Wallets are not
            people: wallets funded from one source are likely one owner.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>Timing.</b> A claim sent a minute after the buy stands out. There is no deadline; a relayer can send your claim at a random moment.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>What you do next.</b> If the new address sends its tokens to the wallet that paid, or is funded from it, the link is back. Tickets
            claimed to one address are seen to belong together.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>Sending the claim yourself.</b> Without a relayer, the sender of the claim is public.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>The relayer's view.</b> A relayer sees where a request came from on the internet, and which claims were handed to it together: it
            can tell that their receiving addresses belong to one holder. It does not see which ticket is used and cannot redirect the payout.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>The buy is public.</b> Everyone can see that a round will buy, roughly how much, and when. The price limit bounds what a
            front-runner can take; it does not hide the buy.
          </li>
        </ul>
      </div>

      <div className="card stack">
        <h3>How anyone can check the rules</h3>
        <ul className="stack muted" style={{ margin: 0, paddingLeft: 20 }}>
          <li>
            <b style={{ color: 'var(--text)' }}>No owner.</b> The contract cannot be upgraded or paused, its source is public, and a round's terms cannot change after it opens.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>Every ticket is readable.</b> Each round page rebuilds the round in your browser and sets what the contract owes against what it
            holds.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>One ticket, one payout.</b> Each proof carries a number that is the same for the same ticket and tells nothing about it; the
            contract refuses a number it has seen.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>The proofs are Semaphore's.</b> The audited Semaphore v4 circuit and verifier, unchanged. Shoal adds no cryptography of its own.
          </li>
        </ul>
      </div>

      <div className="card stack">
        <h3>What a round can set</h3>
        <ul className="stack muted" style={{ margin: 0, paddingLeft: 20 }}>
          <li>
            <b style={{ color: 'var(--text)' }}>Invited wallets.</b> Only listed wallets take tickets. The list is public; the opener can add to it and never remove.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>Private invitations.</b> Codes that name no wallet, made on the <a href="#/invite">Invitations</a> page. The chain shows that an
            invited person paid, not which. The opener still knows whom each code came from, and whoever holds a code's key can use it.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>A cap per wallet and a fewest number of wallets.</b> Below that number the round does not buy and pays everyone back. Both count
            wallets, not people.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>Claims that open later.</b> Shares are kept back for up to thirty days after the buy. A round that fails pays back at once.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>
              Shares in <Term word="parts" />.
            </b>{' '}
            Up to eight equal parts over at most a year, each claimed with its own proof to an address of its own. Each claim pays its own fee.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>A runner for the buy.</b> For five minutes after the close only the named address may make the buy, so that nobody wraps it in a
            trade of their own. It cannot change the price, the size or where the tokens go.
          </li>
        </ul>
      </div>

      <div className="card stack">
        <h3>Lifting the privacy yourself</h3>
        <p className="muted">
          A <a href="#/disclose">disclosure</a> opens exactly one of your tickets to whoever you hand it to: which wallet paid for it and where its payout went. A{' '}
          <a href="#/pass">backer pass</a> proves that an address backed a round without saying which wallet paid.
        </p>
      </div>

      <div className="card stack" data-testid="how-words">
        <h3>Words</h3>
        <dl className="words">
          {(Object.keys(WORDS) as Word[]).map((w) => (
            <div key={w}>
              <dt>{w}</dt>
              <dd>{WORDS[w][0]!.toUpperCase() + WORDS[w].slice(1)}.</dd>
            </div>
          ))}
        </dl>
      </div>

      <details className="card more">
        <summary>OpenFour, other quote assets, and a quantum computer</summary>
        <div className="stack muted" style={{ marginTop: 14 }}>
          <p>
            Shoal reads OpenFour's Registry to find the Core, asks whether the token is its own and still on its curve, and buys with the Core's own <code>buyByBudget</code>.
            Nothing is copied or wrapped. A sealed launch works with this Shoal contract only: the address is fixed in the module's code.
          </p>
          <p>
            A token priced in another asset than {network.currency} takes its tickets in that asset and pays back in it; your wallet first allows Shoal to take exactly the price of
            your tickets.
          </p>
          <p>
            Which ticket a claim used is hidden by the proof itself, so a record of today's chain would not give it up to a quantum computer later. Forging a proof rests on
            elliptic curves, and puts a round's money at risk only while it sits unclaimed. A ticket key made from a wallet signature is only as private as that wallet's key; a
            random key file does not depend on it.
          </p>
        </div>
      </details>
    </div>
  )
}
