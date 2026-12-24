# Threat model

This file goes through Shoal the way an attacker would: what there is to take or to learn, who might try, what each of them can do, and what stops them or does not. The [README](README.md#privacy-model) has the short version. [LIMITS.md](LIMITS.md) lists what Shoal does not do.

## What is protected

1. **The money.** Tickets paid into a round, the tokens the round bought, and what the buy left unspent. All rounds keep their money in the one contract.
2. **The link between payer and holder.** Which paying wallet is behind an address that receives a share.
3. **The price.** Every ticket of a round gets the same number of tokens, and no fewer than the round's price limit.
4. **The right to disclose.** Only the holder of a ticket can open it to someone else, and only that ticket.

Not protected, and not claimed: that a wallet took tickets and how many, the size and price of the buy, and that an address received a share. These are public on purpose, so that a round can be checked.

This is a choice between two kinds of privacy. Designs that encrypt each order hide how much a buyer put in, and leave the buyer's wallet as the holder for everyone to see afterwards. Shoal does the other half: what a wallet paid is public, in equal tickets so that no single order stands out, and who holds the tokens afterwards is not. The two do not exclude each other.

## What is trusted

| What                                    | Why it has to be trusted                                                                       | What limits the trust                                                                                                                   |
| --------------------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| The chain                               | Orders transactions and keeps the record.                                                      | The same trust every contract on it needs.                                                                                              |
| OpenFour's Registry and Core            | Shoal asks the Registry for the Core and the Core for a token's state, and buys from it.       | A round checks what it received by its own balance, never by what the Core says. A Core that takes more than the pot cannot: see below. |
| Semaphore v4 and its trusted setup      | Proofs are sound only if the setup's secret was destroyed by at least one of its participants. | The circuit, the setup and the verifier are the audited ones, unchanged. Shoal adds no cryptography.                                    |
| The token and the asset it is priced in | A token contract can do what it likes with its own balances.                                   | It can only hurt rounds of that token. Other rounds are reckoned by what arrived for them.                                              |
| The browser that makes the proof        | It holds the ticket key.                                                                       | The key never leaves it. The site has no backend.                                                                                       |

Nobody is trusted with a key. The contract has no owner, no upgrade and no pause. The opener of a round sets its terms and nothing more.

## Who might attack, and what happens

The test that shows each of these stopped is named in [docs/THREAT_TESTS.md](docs/THREAT_TESTS.md).

### Someone watching the chain

- **Joins payers to holders.** Sees both lists. A proof says "one of this round's tickets" and carries a nullifier that is a hash of the ticket's secret and the round, which tells nothing about which ticket. The join is left to guessing among the round's tickets. How good a guess is depends on the round, see [What narrows the guess](#what-narrows-the-guess).
- **Replays a claim**, in this round, another round or another chain. The nullifier is spent; the proof's scope names the chain, the contract and the round.
- **Copies a pending claim and changes where it pays.** The proof signs the action, the recipient, the relayer, the fee and the gift. Any change and it no longer verifies.

### A relayer

- **Redirects a payout, raises its fee, keeps the gift.** All signed by the proof.
- **Refuses to serve.** Can. The holder uses another relayer or sends from a wallet. Claims and refunds have no deadline.
- **Logs who connects.** Sees an internet address and a receiving address. Does not see the ticket. A holder for whom this matters connects through a VPN or Tor.

### Someone who wants the relayer's coin

A relayer pays gas for strangers. The attacks are requests that cost it more than they pay: a recipient contract that burns gas when paid, a request that passes a check and fails when sent, a round with tickets too small to cover gas, a gift priced too low. The relayer prices its fee by what OpenFour would pay for the tokens now, with a margin on the gift; fixes and caps the gas before sending; refuses recipients that need more; and refuses rounds too small to serve. The end-to-end test includes a recipient built to burn gas. A relayer serves rounds paid in another asset only if it does not charge for gas, because a sale on OpenFour then pays in that asset and says nothing about the price of gas.

A relayer that also makes buys pays the gas of a whole buy. It makes them only for rounds that named it as runner, tries a round once a minute however the round's number is written, makes no more than a set number of buys an hour, and uses a key of its own for buys whenever it sends them privately, so that a buy that a private endpoint is slow to land neither holds up claims nor takes their place. A request that cannot lead to a buy, such as one for a round whose price limit cannot be met, sends nothing and does not count against the hour. It waits half a minute for such a buy and then gives up; the transaction it signed can still land later.

### A trader who sees the round coming

- **Buys before the round's buy and sells after it.** The buy is one public transaction, and the round's size is public before it. The price limit is the least every ticket accepts; past it the buy is not made and tickets are paid back in full. Inside the limit a sandwich is possible. A launch made with the SealedOpening module has no one in front: OpenFour refuses every buy before the opening round's.
- **Wraps the buy in its own trade.** Because anyone may make the buy, a contract can buy, call the round's buy and sell in one transaction, without ever seeing a pending transaction; a private send alone does not stop that. A round can therefore name a runner, the only address that may make the buy for the first five minutes after the sale closes. A relayer that is the runner and hands the buy only to a private transaction endpoint leaves nothing to wrap and nothing to see before the block, at the price of trusting that endpoint not to leak. A trader can still buy before the close and sell after the round's buy in separate transactions, holding the position in between, or hold the price past the limit for the runner's five minutes and wrap the buy afterwards. The price limit bounds what the round loses in every case, so a round that wants little taken sets its limit close to the quote. If the runner does not act in its five minutes, anyone may make the buy.
- **Chooses the moment of the buy.** Anyone can make the buy, inside a window the round fixed, after the runner's five minutes if the round named one. The limit holds whoever does.
- **Makes the buy fail on purpose** by pushing the price past the limit for the whole window. Costs the attacker the price move for as long as it lasts; tickets are paid back in full.

### Someone who sees a ticket purchase before it is mined

- **Sends the same commitment first.** The contract takes each commitment once per round, so the copied purchase lands and the original fails. The attacker has paid for a ticket whose key only the original buyer holds, so the ticket is the buyer's. The buyer sends again with the next commitment.

### The opener of a round

- **Sets terms that hurt buyers.** Terms are fixed and public before anyone pays. The site shows the price limit against OpenFour's quote at that moment.
- **Opens a round that cannot succeed.** Tickets are paid back in full.
- **Takes most of a round under one wallet.** A round can set a per-wallet limit. It raises the cost, since each further wallet has to be funded and is seen buying, and it does not prove one person.
- **Fills a round alone, under a few wallets, so that the one honest buyer has nobody to hide among.** A round can set the fewest different wallets that must take tickets, and the contract does not buy below it. Each wallet the attacker adds must be funded, is seen buying, and still holds only its own tickets: the attacker learns which claims are not theirs, so a round where an attacker holds all tickets but one hides nothing for that one. The floor makes this cost wallets and coin; it cannot make it impossible.
- **Takes every ticket to make a round fail.** Where a round needs a least number of wallets, one wallet that took every ticket would fail it and be paid back in full, shutting the others out at no cost; against a sealed launch, repeated until the sealed time ends, that would hand the first buy to the attacker. The contract refuses to open such a round: with a wallet floor, the cap per wallet must be small enough that fewer wallets cannot take every ticket. Filling the round then takes at least that many wallets, and a full round with enough wallets buys.
- **Launches a token that looks sealed and is not.** A creator could write a module of their own that lets a chosen wallet in first. SealedOpening cannot be pointed at another contract: the Shoal it obeys is fixed in its code, so a token whose trade module is the registered SealedOpening is sealed by this Shoal. The site says "sealed" only for that module.

### A hostile token, or a hostile asset it is priced in

- **Re-enters during a payout or the buy.** Every function that moves money is guarded against re-entry, and state is written before any transfer.
- **Delivers less than was sent** (a tax on transfer). For the token: a ticket's share is what the contract received, measured by its balance. For the asset tickets are paid in: a ticket that arrives short is refused.
- **Reports false balances.** It can break rounds of that token, or rounds paid in that asset. A round's share is fixed from the change in the contract's balance during its own buy, so a lie costs the rounds that use the liar.
- **Freezes the contract's balance** (an issuer that can blacklist holders). That asset's rounds cannot pay out until it is lifted. Other rounds are untouched.
- **Takes more than the pot through the allowance.** For the one call, the Core is allowed exactly the pot, and the allowance is set back to zero in the same transaction.

### Someone who demands proof of origin

A holder opens one ticket with a disclosure: which wallet paid for it and where it was paid out, checked by the reader against the contract. Each ticket has its own secret, so the same wallet's other tickets stay closed. The site refuses to open a ticket that is not paid out, because the disclosure holds that ticket's secret.

### A future quantum computer

Which ticket a claim used is hidden by a hash and by the zero-knowledge property of the proof. A recording of today's chain does not give it up later, as long as the ticket key stays secret. A key derived from a wallet signature is as secret as the wallet's key, which such a machine could recover; a random key file does not depend on the wallet, and the site offers both. Forging a proof is another matter: Groth16 rests on pairings, as the chain's own signatures rest on curves. A forger could take a round's unclaimed money. Shoal is not post-quantum secure; the privacy of past claims does not expire.

## What narrows the guess

A claim hides among the tickets of its round, and no better than that.

- **A small or lopsided round.** If one wallet took nine of ten tickets, nine of ten claims are that wallet's. With `n` tickets of which a wallet took `k`, a claim is that wallet's with chance `k/n` before anything else is known. Every round page shows the two numbers. The opener can set both a cap per wallet and a least number of wallets, and the contract keeps to them.
- **Timing.** A claim minutes after a purchase, or the first claim after the buy, stands out. A relayer can hold a claim and send it at a random moment within a span the holder names, which takes the holder's own clock out of the chain's record. It does not hide the time from the relayer, and in a round with few claims a random moment is still one of few.
- **What the new address does next.** Tokens sent to the paying wallet, or coin received from it, restore the link. The observer tool looks for the first; a plain transfer of coin shows in any explorer, and the tool says that it did not look. Several tickets claimed to one address are seen to belong together.
- **Sending the claim from the paying wallet.** The sender is public. The site warns before it.
- **Coin for fees.** An address funded from the owner's wallet is linked to it. A claim can carry a gift of coin that the relayer adds and the proof signs, so the address never needs funding.

## Where data goes

The chain is not the only place that learns something. This is what each party off the chain sees when someone uses the site.

| Party                                   | What it sees                                                                                                                                                                                                                                                                      | What it does not see                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The page's host (a static site)         | The internet address that fetched the page. The page has no server of its own and sends nothing back to its host.                                                                                                                                                                 | Wallets, tickets, keys, proofs.                                                                                                                                                                                                                                                                                                                           |
| The network node the page reads through | The internet address; the connected wallet's address (its balance and allowance are read); the round being looked at.                                                                                                                                                             | Which tickets are that wallet's, and where they are claimed to. The page reads all tickets of the round and all its payout events, the same requests whoever asks, and matches them against the ticket key in the browser. It never asks about one ticket's mark: that question would tell the node, before the claim, which mark belongs to this wallet. |
| The node the wallet app sends through   | The transactions the wallet sends: ticket purchases, and a claim only if it is sent from that wallet.                                                                                                                                                                             | A claim sent by a relayer.                                                                                                                                                                                                                                                                                                                                |
| A relayer                               | The internet address a request came from, the request itself (round, receiving address, fee, proof), and when it arrived. A relayer on someone else's servers, as the Worker on Cloudflare is, shows the same to that host; a held request stays in its storage until it is sent. | The paying wallet and the ticket. A holder who wants to keep the internet address from it uses a VPN or Tor; the request is plain HTTPS.                                                                                                                                                                                                                  |
| The browser's storage                   | The ticket key (derived from a wallet signature, or a random key file), the keys of new receiving wallets made in the page until they are saved, and which tickets this browser has paid out.                                                                                     | Nothing leaves it. Someone with the device has what the page has: clear the site's data on a shared machine.                                                                                                                                                                                                                                              |

Two of these parties together learn more than either alone: the node a wallet sends through sees the paying wallet and its internet address, and a relayer sees the receiving address and the internet address of the request. If the same internet address is used for both and the two compare notes, they join the wallet to the address. Sending the claim from another connection, or through a VPN or Tor, breaks that join.

If a node does not serve a round's history, the page says so and goes by what this browser paid out itself; it still does not ask per ticket. A direct claim from the connected wallet is simulated through the node first, and that claim is public as that wallet's in any case.

## The observer, run

The list above is what we know of; `sdk/src/observer.ts` is that list as a program. Given a round and a node, and no ticket key, it reads who paid for each ticket and every payout, and tries each join in turn:

| Join                                                                                    | What it reads                                                                    | Result                                                                             |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| The payout went to a wallet that bought tickets                                         | The round's payers and payout events                                             | Tied to that wallet                                                                |
| The claim was sent by a wallet that bought tickets                                      | The sender of each payout transaction                                            | Tied to that wallet                                                                |
| The receiving address and a paying wallet later moved the round's token between them    | The token's transfer events after the first payout                               | Tied to that wallet                                                                |
| The receiving address sent the token to an address that passed it on to a paying wallet | The token's transfer events, one step further                                    | Tied to that wallet                                                                |
| The receiving address held coin before it was paid, sent by a paying wallet             | The address's state before its first payout, then the block that first funded it | Tied to that wallet                                                                |
| Its first coin came from the address that also first funded exactly one paying wallet   | The same search, for every paying wallet                                         | Tied to that wallet; reported if it funded several                                 |
| The same address was paid in other rounds of the contract                               | Every ticket and payout event of the contract                                    | Only wallets that paid in all of those rounds are left; tied if that is one wallet |
| Several receiving addresses sent the token to one ordinary address                      | The token's transfer events                                                      | Reported: one owner, or one buyer of all of them                                   |
| The receiving address was not new, or bought tickets itself in another round            | State before the payout; the contract's events                                   | Reported                                                                           |
| Several tickets went to one address                                                     | Payouts per address against tickets per wallet                                   | Narrowed to the wallets that hold that many                                        |
| A claim sent without a relayer by some other address                                    | The sender                                                                       | A lead of its own, reported                                                        |
| The first payout, or a payout within an hour of the sale closing                        | Block times                                                                      | Reported                                                                           |

For every receiving address that nothing ties to a wallet it gives the best guess and how often such a guess is right: with `m` tickets on the address and `k` unclaimed-for tickets on a wallet, the wallet's weight is the number of ways to pick `m` of its `k`. It says what it did not look at: coin that reached a receiving address from inside another contract call needs a tracing node; whether a paying wallet was active on the chain around the time of a payout, and coin sent to a receiving address after it was paid, need an index of every transaction; and nothing off the chain is seen. The searches for an address's earlier state need a node that serves old state, and where it does not the program says so instead of reporting nothing found.

`scripts/observer-test.ts` sets it against a round of 30 wallets and 60 tickets on a copy of BNB Chain. Seven careless claims, one for each join in the table that ties, are each tied to their wallet; twelve careful ones are not; the best guess for a careful claim is right 5.7% of the time, where a blind guess among 30 wallets is right 3.3%. The gap is the wallets' unequal ticket counts, which are public. The round page runs the same program in the browser for any finished round.

## How anyone checks a round

- Every ticket is readable from the contract. The site rebuilds the round's tree in the browser and compares the root with the one proofs are checked against.
- What the contract owes is added up over all rounds, per asset, and set against what it holds.
- `sdk/src/audit.ts` does the same from a script.

## Misuse

- **Passing money through.** A round that fails pays tickets back to any address, so a round with terms that cannot be met could be used to move coin, or the asset it is paid in, from one address to another unseen. Deposits are public and in fixed sizes, the hiding set is one round's tickets, and a relayer can refuse what it is not allowed to serve. A deployment that needs more runs a screening relayer and a site that lists only rounds it has checked; the contract leaves room for both and owns neither.
- **Hiding insiders.** A team can buy its own launch through a round. That the round bought, how much and at what price stays public, and every ticket paid the same.
- **A disclosure in the wrong hands** shows its link for good and lets the reader make backer passes from that ticket. Nothing can be taken with it.
- **Passes are per ticket, not per person.**

## Reviews so far

The round contract has tests and four adversarial reviews made during the hackathon, and no external audit. What they found and what was done is in [SECURITY_REVIEW.md](SECURITY_REVIEW.md).
