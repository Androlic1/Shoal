import { network } from '../config'

export function How() {
  return (
    <div className="stack-l" style={{ maxWidth: 880, margin: '0 auto' }}>
      <div>
        <h2>How Shoal works</h2>
        <p className="muted" style={{ marginTop: 8 }}>
          Buying a memecoin in public tells everyone two things you may not want told: that you are about to buy, and which wallet now holds what. Shoal takes away both. It is one
          small contract on BNB Chain that buys through OpenFour, and it has no owner. Designs that seal or encrypt the bid hide how much you put in and leave your wallet as the
          public holder; Shoal hides the holder.
        </p>
      </div>

      <div className="card stack">
        <h3>The sealed launch</h3>
        <p className="muted">
          The main use is a token launch whose first buy is one round. The creator launches on OpenFour with Shoal's module, <code>SealedOpening</code>, and from then on:
        </p>
        <ul className="stack muted" style={{ margin: 0, paddingLeft: 20 }}>
          <li>
            <b style={{ color: 'var(--text)' }}>Nobody buys before the round.</b> The creator names one round here as the opening round, once, and it cannot be changed. Until that
            round has made its one buy, OpenFour refuses every other buy of the token: by a bot, by its creator, and by any other round, the creator's own included.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>Only invited wallets take tickets.</b> The round names its wallets, caps the tickets of each and needs a least number of them. It
            can invite privately as well: by a code that names no wallet.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>One price for all.</b> The pot buys once. Every ticket gets the same number of tokens.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>Claims open later.</b> The round keeps the shares back for a set time, and a relayer sends each claim at a moment of its own
            choosing after that.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>Holders end at addresses nobody can tie to them.</b> The proof never says which ticket it spends.
          </li>
        </ul>
        {network.launchRound !== undefined && (
          <p className="small muted">
            <a href={`#/round/${network.launchRound}`}>Round {network.launchRound}</a> on {network.name} was run this way from start to finish, with the author's own test wallets.
            Its page shows what an observer with public data can and cannot tie.
          </p>
        )}
      </div>

      <div className="card stack">
        <h3>The round</h3>
        <div className="steps stack">
          <div className="step">
            <b>Tickets.</b>
            <p>
              A round is opened for one OpenFour token, with a ticket size, a closing time and a price limit. Until it closes anyone can take tickets. Every ticket costs the same.
              With the payment goes a commitment: the public half of a key made in your browser.
            </p>
          </div>
          <div className="step">
            <b>One buy.</b>
            <p>
              After the close, anyone can press the button. The contract sends the whole pot to OpenFour in a single buy. Every ticket gets the same number of tokens, so there is
              no first buyer and no last one, and nobody to get in front of. If OpenFour cannot give at least the price limit per ticket, the buy is not made and every ticket is
              paid back in full.
            </p>
          </div>
          <div className="step">
            <b>Claims.</b>
            <p>
              To take a ticket's share you send a zero-knowledge proof: "I hold the key of one of this round's tickets, and this ticket has not been used." The contract checks the
              proof and pays the address the proof names. It never learns which ticket it was. A relayer can send the transaction for you, so the wallet that paid never appears
              next to the wallet that receives.
            </p>
          </div>
        </div>
      </div>

      <div className="card stack">
        <h3>What stays private, and from whom</h3>
        <div className="scroll-x">
          <table className="see">
            <thead>
              <tr>
                <th>Fact</th>
                <th>Anyone watching the chain</th>
                <th>The relayer</th>
                <th>The round's opener</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>That a wallet paid for tickets, and how many</td>
                <td className="yes">Sees</td>
                <td className="yes">Sees</td>
                <td className="yes">Sees</td>
              </tr>
              <tr>
                <td>The buy, its price, the share per ticket</td>
                <td className="yes">Sees</td>
                <td className="yes">Sees</td>
                <td className="yes">Sees</td>
              </tr>
              <tr>
                <td>That an address received a share</td>
                <td className="yes">Sees</td>
                <td className="yes">Sees</td>
                <td className="yes">Sees</td>
              </tr>
              <tr>
                <td>Which ticket a claim used</td>
                <td className="no">Cannot</td>
                <td className="no">Cannot</td>
                <td className="no">Cannot</td>
              </tr>
              <tr>
                <td>Which paying wallet is behind a receiving address</td>
                <td className="no">A guess among the round's tickets</td>
                <td className="no">A guess, unless it also learns the internet address the wallet paid from</td>
                <td className="no">A guess; by elimination if it holds the other tickets</td>
              </tr>
              <tr>
                <td>The internet address a claim was sent from</td>
                <td className="no">Cannot</td>
                <td className="yes">Sees</td>
                <td className="no">Cannot</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="small muted">
          The opener of a round is just the wallet that set its terms. It holds no key, gets no fee and has no way to touch the money. The same goes for whoever presses the buy
          button.
        </p>
      </div>

      <div className="card stack">
        <h3>How anyone can check the rules</h3>
        <ul className="stack muted" style={{ margin: 0, paddingLeft: 20 }}>
          <li>
            <b style={{ color: 'var(--text)' }}>The contract is the only actor.</b> It has no owner, cannot be upgraded or paused, and its source is public. A round's terms cannot
            be changed after it opens.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>Every ticket is readable.</b> The contract hands out the full list. Each round page has a button that rebuilds the round's tree in
            your browser and compares it with the contract's.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>The books add up in public.</b> What the contract owes over all rounds is set against what it holds, in your browser.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>One ticket, one payout.</b> Each proof carries a number that is the same for the same ticket and tells nothing about it. The
            contract refuses a number it has seen.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>The proofs are Semaphore's.</b> The circuit and the on-chain verifier are the audited Semaphore v4 ones, unchanged. Shoal adds no
            cryptography of its own.
          </li>
        </ul>
      </div>

      <div className="card stack">
        <h3>Lifting the privacy yourself</h3>
        <p className="muted">
          Sometimes you need to show where tokens came from: to an accountant, an auditor, an exchange. A <a href="#/disclose">disclosure</a> opens exactly one of your tickets to
          whoever you hand it to. They check it against the contract and see which wallet paid for that ticket and where its payout went. It opens nothing else, and nobody but the
          ticket's holder can make one.
        </p>
      </div>

      <div className="card stack">
        <h3>What can still give you away</h3>
        <ul className="stack muted" style={{ margin: 0, paddingLeft: 20 }}>
          <li>
            <b style={{ color: 'var(--text)' }}>A small round.</b> You hide among the round's tickets. If one wallet bought nine of ten tickets, nine of ten claims are that
            wallet's. Wallets are not people: wallets that got their first coin from one source are likely one owner, and the observer on each finished round groups them.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>Timing.</b> A claim sent a minute after the buy, while nobody else has claimed, stands out. There is no deadline for claiming, and a
            relayer can hold your claim and send it at a random moment within a span you name. A round can also keep its shares back for a set time after the buy, so that nobody
            claims in the first minutes; a claim handed to the relayer before then is sent at a random moment after claims open.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>What you do next.</b> If the new address sends the tokens straight to the wallet that paid, or is funded from it, the link is back.
            Many tickets claimed to one address are seen to belong together.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>Sending the claim yourself.</b> Without a relayer, the sender of the claim is public. Use a relayer, or a wallet that has no tie to
            the payer.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>The relayer's view.</b> A relayer sees where a request came from on the internet. It does not see which ticket is being used and
            cannot redirect the payout.
          </li>
          <li>
            <b style={{ color: 'var(--text)' }}>The buy is public.</b> Everyone can see that a round will buy, roughly how much, and when. The price limit bounds what a
            front-runner can take; it does not hide the buy.
          </li>
        </ul>
      </div>

      <div className="card stack">
        <h3>If a quantum computer arrives</h3>
        <p className="muted">
          Which ticket a claim used is hidden by the proof itself, not by a hard problem that such a machine would solve; a record of today's chain would not give it up later.
          Forging a proof is another matter: that rests on elliptic curves, like most of today's chains, and a round's money is at risk from forgery only while it sits unclaimed.
          One thing is in your hands. A ticket key made from a wallet signature is only as private as that wallet's key. A random ticket key file does not depend on the wallet at
          all.
        </p>
      </div>

      <div className="card stack">
        <h3>Where OpenFour comes in</h3>
        <p className="muted">
          Shoal reads OpenFour's Registry to find the Core, asks the Core whether the token is one of its own, still on its curve and priced in {network.currency}, and buys with
          the Core's own <code>buyByBudget</code>. Price estimates on this site come from OpenFour's estimator. Nothing is copied or wrapped: the tokens bought are the token's own,
          and they leave the contract only to the addresses the proofs name.
        </p>
        <h3>A launch that opens with a round</h3>
        <p>
          OpenFour launches are built from modules, and one of them decides who may buy. Shoal comes with such a module, <code>SealedOpening</code>. A token launched with it cannot
          be bought by anyone, not by a bot and not by its own creator, until the one round its creator named as the opening round has made its buy at one price for every ticket.
          The round's page says whether it is that round; no other round can buy first, and the choice cannot be changed. Then the token trades like any other. If the round never
          buys, the token opens by itself when the sealed time runs out. There is no first buyer to race to be.
        </p>
        <h3>Tokens priced in something else, and a limit per wallet</h3>
        <p>
          OpenFour prices some tokens in another asset than {network.currency}, as Stock Meme tokens are. A round for such a token takes its tickets in that asset, buys with it and
          pays back in it; your wallet first allows Shoal to take exactly the price of your tickets. A round can also cap how many tickets one wallet may take, so that a launch is
          not mostly one buyer. The cap counts paying wallets, not people: it makes taking a round cost more, and each further wallet is seen buying.
        </p>
        <h3>Invited wallets, by address</h3>
        <p>
          A round can be opened for a list of wallets. Only they can take tickets, and anyone else is refused. The opener can add wallets while tickets are sold and cannot remove
          one. The list is public and names addresses, not people. With the cap per wallet it decides who is in a launch's first buy, where otherwise it would be whoever pays
          first.
        </p>
        <h3>Private invitations</h3>
        <p>
          A list of addresses tells everyone, for good, who was let into a round. A round can list invitations that name no wallet instead, or beside such a list. Whoever is
          invited makes a code on the <a href="#/invite">Invitations</a> page and sends it to the opener, who puts it on the round's list. Taking tickets then needs a proof, made
          in the browser, of holding the key of one of the listed codes; it does not say which, and it is bound to the paying wallet and the tickets it buys, so nobody can copy it
          from a pending transaction. The chain shows that an invited person paid from that wallet. The opener still knows whom each code came from, an invitation serves one wallet
          in a round, and whoever holds its key can use it: the round counts invitations, not people.
        </p>
        <h3>Shares in parts</h3>
        <p>
          A round can pay each ticket's share in up to eight equal parts: the first when claims open, the others a fixed time apart, over at most a year. Every part is claimed on
          its own, with its own proof, and can go to an address of its own; nothing on the chain says that two claims are parts of one ticket. Those who backed the round cannot
          sell everything on the first day, and each part still ends at an address nobody can tie to the wallet that paid. Each claim pays its own fee, and the page states a
          relayer's fee in tokens and in percent before the claim is made.
        </p>
        <h3>Claims that open later</h3>
        <p>
          A round can keep its shares back for a set time after its buy, up to thirty days. Nobody can claim before that, with or without a relayer. It sets the earliest time of a
          claim and no latest; a round that fails pays back at once.
        </p>
        <h3>The smallest crowd</h3>
        <p>
          A claim hides among the wallets that paid into its round, so a round few wallets paid into hides little. Whoever opens a round can set the fewest different wallets that
          must take tickets. The contract counts them, and below that number it does not buy: the round fails and every ticket is paid back. It counts wallets, not people, like the
          cap above; what it gives a buyer is a number known before paying, kept by the contract and not by a promise. Such a round must also cap the tickets per wallet, tightly
          enough that fewer wallets cannot take every ticket; otherwise one wallet could fill the round, fail it and be paid back in full.
        </p>
        <h3>Who makes the buy</h3>
        <p>
          Anyone may make a round's buy, so no round waits on one person. That also means a contract could buy, make the round's buy and sell, all in one transaction, and keep what
          the price limit leaves room for. A round can name a runner: for the first five minutes after the sale closes only that address may make the buy, and anyone after that. A
          relayer that is the runner can hand its transaction straight to block builders, so that it is first seen inside its block. The runner cannot change the price limit, the
          size of the buy or where the tokens go.
        </p>
        <p>
          A sealed launch also refuses sells until its opening round has bought, and it works with this Shoal contract only: the address is fixed in the module's code, so a launch
          cannot be pointed at a look-alike that lets a chosen wallet in first.
        </p>
      </div>
    </div>
  )
}
