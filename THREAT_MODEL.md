# Threat model

This file goes through Shoal the way an attacker would: what there is to take or to learn, who might try, what each of them can do, and what stops them or does not. The [README](README.md#what-is-hidden-and-from-whom) has the short version. [LIMITS.md](LIMITS.md) lists what Shoal does not do.

## Summary

- **What is hidden.** Which paying wallet stands behind an address that received a share. Who paid, how many tickets, the one buy, its price and every receiving address are public.
- **How.** Equal tickets, one buy for all, and at claim a Semaphore proof of "one of this round's tickets". Shoal adds no cryptography. The contract has no owner, no upgrade and no pause.
- **How well.** A claim hides among the tickets of its round and no better. Wallets are not people: wallets funded from one source count as one owner. Timing, the choice of relayer, a fee that differs from the others' and what a new address does next all narrow the guess ([What narrows the guess](#what-narrows-the-guess)).
- **What was measured, and on whose wallets.** A program plays the observer with public data only. Its runs on the test network used the author's own wallets and one relayer run by the author; in the launch described here a third of the receiving addresses have acted since they were paid, and for the rest it could test nothing beyond funding, senders and timing. It shows what the chain gives away about a round of that shape, not how a crowd of strangers behaves ([The observer, run](#the-observer-run)).
- **Who is trusted.** The chain, OpenFour's Core, Semaphore's setup, the token, and the browser that holds the ticket key. A relayer sees an internet address and a receiving address, never the ticket, and it sees which claims were handed to it together, so it can tell that their receiving addresses are one holder's. It can refuse or delay a claim; it cannot redirect or take one.
- **The hardest objection: hidden holders help insiders.** A team could fill its own sealed launch and sell from addresses nobody can tie to it, and anyone could pass coin through a token of their own. The token's module names an opening round only if it needs at least 10 wallets, lets no wallet take more than a tenth, pays shares in parts over at least an hour, and must make its buy before the seal ends; the wallets that paid stay public. That sets a cost and leaves a record. It does not prove ten people ([Misuse](#misuse)).
- **Not done.** No external audit, no identity check or third-party allowlist, no second relayer, no Tor endpoint ([LIMITS.md](LIMITS.md)).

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
- **Replays a claim**, in this round, another round or another chain. The nullifier is spent; the proof's scope names the chain, the contract, the round and, where a round pays in parts, the part.
- **Joins the parts of one ticket.** In a round that pays shares in parts, each part of a ticket is claimed under a scope of its own, so its nullifier has nothing in common with those of the ticket's other parts, and each can be paid to a different address. Nothing on the chain says which claims belong to one ticket. The contract also counts the claims of each part and refuses to pay a part to more tickets than were sold, so the round cannot pay out more than it bought even if a proof were wrong. What the holder does with the addresses afterwards can still join them, as with any claim.

  The amounts a claim carries are public too: the relayer's fee and the gift of coin are signed by the proof and written into the `Claimed` event. A relayer that priced them by the token's price of the moment would give the claims one holder asked for in one sitting the same fee and gift, and other amounts to a holder who asked at another price; equal amounts that few claims carry would then mark the parts of one ticket and date the asking. The relayer in this repository therefore reckons its quote from values that do not move once the round has bought ([Someone who wants the relayer's coin](#someone-who-wants-the-relayers-coin)), so every holder of a round is quoted the same fee and gift for the same part. The observer joins claims that carry the same rare amounts all the same, because another relayer may price differently.

- **Finds out who was invited.** A round by private invitation lists commitments, not wallets. A purchase shows the paying wallet and a mark that is the same whenever that invitation is used in that round; neither says which listed commitment was used, and the mark differs from round to round.
- **Copies a pending claim and changes where it pays.** The proof signs the action, the recipient, the relayer, the fee and the gift. Any change and it no longer verifies.

### A relayer

- **Redirects a payout, raises its fee, keeps the gift.** All signed by the proof.
- **Refuses to serve.** Can. The holder uses another relayer or sends from a wallet. A claim has no deadline; in a round that keeps its shares back, it has an earliest time and no latest. Refunds do not pass through a relayer at all: a failed round pays each wallet back to itself, by a call that anyone may send and that has no deadline either.
- **Holds a claim and then fails to send it.** Can, by fault as well as by choice. Nothing is spent until a claim is paid on the chain: the contract marks a ticket's part as used only inside the transaction that pays it. A claim that a relayer holds and does not send is therefore not lost. The holder makes a new proof and claims from a wallet or through another relayer, and whichever transaction is included first pays; the contract refuses the other with `TicketAlreadySpent`. This happened once on the test network: in round 21 two of the hosted relayer's transactions were priced at nothing, were never included and held back 11 claims until they were replaced by hand ([docs/TESTNET.md](docs/TESTNET.md#round-21-the-sealed-launch)). No claim was lost, and further requests for one of the waiting claims, with proofs of their own, were still good until the first was paid. What the holders lost was the timing: the 11 payouts landed together and not at their random moments, and with one relayer there was nowhere else to hand them that would not have stood apart. A holder also has to notice. The relayer says what became of a held claim only when asked, to whoever holds the number it gave for that claim; the site keeps those numbers in the browser and asks when the round's page is opened again there.
- **Logs who connects.** Sees an internet address and a receiving address. Does not see the ticket. A holder for whom this matters connects through a VPN or Tor.
- **Joins the receiving addresses of one holder.** The site hands every claim of a sitting to the relayer in one go: one request for each part, each naming its receiving address, all from one internet address within the minutes the proofs take. The chain does not say that these addresses belong together. The relayer knows it, for every holder who claims this way, and a relayer that holds claims keeps each request, with its receiving address, in its storage until it is sent. It still does not learn the paying wallet or the ticket. With one relayer for everyone, as on the test network, one party holds this for the whole round. A holder who does not accept that hands over the parts in separate sittings from separate connections, or sends some from a wallet of their own; neither is done for them.

### Someone who wants the relayer's coin

A relayer pays gas for strangers. The attacks are requests that cost it more than they pay: a recipient contract that burns gas when paid, a request that passes a check and fails when sent, a round with tickets too small to cover gas, a gift priced too low.

The relayer's quote is fixed for a round. Its fee is its own part of the share (1% on the test network), plus tokens for what it lays out, the gift and, where it charges for it, the gas at a gas price it fixes when it starts. Those costs are turned into tokens at the price the round itself bought at, with a quarter on top. Nothing in the quote follows the token's price, so it is the same for every holder of a round and part, whenever it is asked. The whole fee stays within the contract's limit of 10% of the part: gas that does not fit means the relayer does not serve the round, and a gift that does not fit is cut to what the room pays for, the same cut for everyone.

What keeps the relayer from loss is a separate check, made when it quotes and again when it sends: the tokens it takes above its own part must sell on OpenFour now for at least the coin it lays out. While they do not, it refuses, and the holder claims without the gift or from a wallet. With a quarter on top, that is when a share sells for less than four fifths of what the round paid for it. The relayer does not lose coin on a claim it sends; what it gives up is service on a token that has fallen that far, and gain when a token has risen. A request made with an earlier version's fee is still sent if it passes the same check.

It also fixes and caps the gas before sending, refuses recipients that need more, and refuses rounds too small to serve. The end-to-end test includes a recipient built to burn gas.

A relayer serves rounds paid in another asset only if it does not charge for gas, because a sale on OpenFour then pays in that asset and says nothing about the price of gas.

A relayer can also sign the creation of a sealed launch, where a developer-owned test set's OpenFour Core has been told to take its signing key. That key signs and holds nothing: no coin, no role on the Core or the Registry, no part in any round.

The relayer writes what it signs itself, from a name, a symbol, a sealed time and the address of the wallet that will send the creation: this deployment's SealedOpening preset and amounts, with that wallet as opener, valid for a quarter of an hour and for that wallet only.

It answers on a test network only, checks before each signature that the preset's trade module is the SealedOpening module of this Shoal contract, and signs a set number an hour for one address and in all. Whoever held the key could create tokens of any preset on that set under any name; no ticket, token or coin of anyone depends on it, and the Core's owner can name another signer at any time.

On OpenFour's own set the signer is OpenFour's and no relayer signs.

A relayer that also makes buys pays the gas of a whole buy. It makes them only for rounds that named it as runner, tries a round once a minute however the round's number is written, makes no more than a set number of buys an hour, and uses a key of its own for buys whenever it sends them privately, so that a buy that a private endpoint is slow to land neither holds up claims nor takes their place.

A request that cannot lead to a buy, such as one for a round whose price limit cannot be met, sends nothing and does not count against the hour. It waits half a minute for such a buy and then gives up; the transaction it signed can still land later.

### A trader who sees the round coming

- **Buys before the round's buy and sells after it.** The buy is one public transaction, and the round's size is public before it. The price limit is the least every ticket accepts; past it the buy is not made and tickets are paid back in full. Inside the limit a sandwich is possible. A launch made with the SealedOpening module has no one in front: OpenFour refuses every buy before the opening round's.
- **Buys directly behind the opening round's buy.** The seal ends with the opening round's buy, in that transaction. Whoever sends the round's `execute` can do it from a contract that buys on OpenFour's Core in the same transaction, right after the round, for any amount; so can anyone whose transaction comes next in the block. That buyer pays more than the round did, since the round's buy has already moved the price, and holds the second position on the curve in public, under its own address. The module does not prevent it. A cap on the size of a trade for a while after the opening buy was considered and not built: the Core does hold a trade to the largest amount a module allows, but it asks per trade, so the same buyer trades again, and a module's answer cannot count what an address has bought. A round that names a runner decides who sends the buy for its first five minutes, and so who can be directly behind it in the same transaction; it does not decide the next transaction.
- **Wraps the buy in its own trade.** Because anyone may make the buy, a contract can buy, call the round's buy and sell in one transaction, without ever seeing a pending transaction; a private send alone does not stop that. A round can therefore name a runner, the only address that may make the buy for the first five minutes after the sale closes.

  A relayer that is the runner and hands the buy only to a private transaction endpoint leaves nothing to wrap and nothing to see before the block, at the price of trusting that endpoint not to leak. A trader can still buy before the close and sell after the round's buy in separate transactions, holding the position in between, or hold the price past the limit for the runner's five minutes and wrap the buy afterwards.

  The price limit bounds what the round loses in every case, so a round that wants little taken sets its limit close to the quote. If the runner does not act in its five minutes, anyone may make the buy.

- **Chooses the moment of the buy.** Anyone can make the buy, inside a window the round fixed, after the runner's five minutes if the round named one. The limit holds whoever does.
- **Makes the buy fail on purpose** by pushing the price past the limit for the whole window. Costs the attacker the price move for as long as it lasts; tickets are paid back in full.

### Someone who sees a ticket purchase before it is mined

- **Sends the same commitment first.** The contract takes each commitment once per round, so the copied purchase lands and the original fails. The attacker has paid for a ticket whose key only the original buyer holds, so the ticket is the buyer's. The buyer sends again with the next commitment.

- **Lifts an invitation proof from a pending purchase.** The proof of a private invitation signs the paying wallet and the tickets it buys. Sent from another wallet, or with other tickets, it does not verify.

### Someone who holds a private invitation

- **Uses it from many wallets to take more than one wallet may.** The first wallet to use an invitation in a round is the only one that can use it again there, and the cap per wallet applies to it. A second wallet with the same invitation is refused (`InvitationAlreadyUsed`).
- **Hands it to someone else.** Can. An invitation is a key, and the contract cannot tell who holds it: it counts invitations, not people. The opener who wants a named person, and can accept that the name is public, invites an address instead.
- **Uses an invitation that was listed and later regretted.** Invitations cannot be taken back, like invited addresses. Every list the round ever had stays valid for proofs, so adding invitations does not shut out a proof made a moment earlier.

### The opener of a round

- **Sets terms that hurt buyers.** Terms are fixed and public before anyone pays. The site shows the price limit against OpenFour's quote at that moment.
- **Opens a round that cannot succeed.** Tickets are paid back in full.
- **Takes most of a round under one wallet.** A round can set a per-wallet limit. It raises the cost, since each further wallet has to be funded and is seen buying, and it does not prove one person.
- **Fills a round alone, under a few wallets, so that the one honest buyer has nobody to hide among.** A round can set the fewest different wallets that must take tickets, and the contract does not buy below it. Each wallet the attacker adds must be funded, is seen buying, and still holds only its own tickets: the attacker learns which claims are not theirs, so a round where an attacker holds all tickets but one hides nothing for that one. The floor makes this cost wallets and coin; it cannot make it impossible.
- **Takes every ticket to make a round fail.** Where a round needs a least number of wallets, one wallet that took every ticket would fail it and be paid back in full, shutting the others out at no cost; against a sealed launch, repeated until the sealed time ends, that would hand the first buy to the attacker. The contract refuses to open such a round: with a wallet floor, the cap per wallet must be small enough that fewer wallets cannot take every ticket. Filling the round then takes at least that many wallets, and a full round with enough wallets buys.
- **Fills a round so that its buy fails.** The price limit is a number of tokens per ticket, and a larger pot gets fewer tokens per ticket on a bonding curve. A limit taken from the price of a small pot would be missed by a full one, so anyone could fail the round by taking the remaining tickets and be paid back in full. The site works out its suggestion for a round with every ticket taken and warns when a typed limit is above that. An opener who sets a tighter limit by hand accepts that a full round may not buy; nobody loses money, and the round is lost.
- **Takes the tickets before the people they were meant for.** Tickets go to whoever pays first, up to the cap per wallet, and the cap counts addresses. In a sealed launch the race for the first buy becomes a race for tickets. Everybody in the round still gets one price, so being first earns nothing on price; it can shut others out of the round. A round can therefore name the wallets that may take tickets: anyone else is refused, and with the cap per wallet the list decides who is in. The list names addresses, and it is public.
- **Invites wallets of their own.** The opener writes the list and can add to it until the sale closes, their own wallets included. Nothing in the contract tells an invited stranger from the opener's second wallet. What the list gives is a public record of who could take part, set before anyone pays and never shortened; where the coin of those wallets first came from is public too, and the observer groups them by it.
- **Learns who came by private invitation.** The opener knows which person sent which code. The chain does not say which code a paying wallet used, so the opener learns it only by elimination: with one invitation given out, or with every invitation used, there is nothing left to guess. The opener can also list codes of their own; as with addresses, nothing tells an invited stranger from the opener.
- **Invites exactly as many wallets as the round needs.** If the floor is 16 wallets and 16 are invited, one that does not come fails the round. Tickets are paid back; an opener who wants the round to buy invites more than the floor.
- **Buys ahead of their own launch through a second round.** The opener of a sealed launch could open a small second round for the token, with no list, make its buy first, and so hold tokens at addresses nobody can tie to them before the announced round has bought; the same buy would open the token to everyone while the announced round is still selling. The module therefore lets one round and no other make the first buy.

  The opener names it once on the token's module (`nameOpeningRound`), it must be the opener's own round for that token and still selling, and it can never be changed; `openingRound` gives it to anyone, and the site says on every round of a sealed token whether it is that round. Until a round is named nothing buys.

  A buyer checks before paying that the round they are paying into is the named one: a round that is not named cannot buy while the seal lasts, so its tickets would be paid back, not bought early. If the named round fails, no round takes its place and the token opens when the sealed time runs out.

- **Names a round that can still buy after the token has opened.** A token sealed for an hour with a round that may buy for a day would be open to everyone from the second hour, while the round has not bought: the opener, or anyone, buys first from a wallet, and the round's buyers get a later and worse price, or none inside their limit. An earlier version of the module allowed this. The module now names a round only if the last moment its buy can be made is no later than the end of the seal (`OpeningRoundCanBuyAfterTheSeal`). Shoal makes a buy only before that moment, so a named round either buys while every other buy is refused, or does not buy at all.
- **Lets the named round fail, to get an open launch at a moment of their choosing.** The opener writes the invitation list and can name a round that nobody will fill, or name none. The token then opens to everyone when the sealed time runs out, and the first buy goes to whoever is fastest at that moment, the opener's own bot among them. The module does not prevent this and cannot: what it does is refuse every buy until the round has bought or the time is up. What a buyer has to go by: the moment is fixed at creation and public (`sealedUntil`), the same for everyone, so this is an ordinary launch at a known time and gives the opener nothing a plain launch would not; and the wallets that paid into the round that failed are paid back in full. A launch that says "sealed" and whose named round is not filling is a launch that will open in the ordinary way.

- **Takes its own sealed launch with a few wallets.** The module names an opening round only if it needs at least 10 different wallets, lets no wallet take more than a tenth of it, releases shares in parts over at least an hour, and cannot buy after the seal ends. The opener can still hold ten wallets; see [Misuse](#an-insider-launch) for what the rules do and do not stop.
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

### A look-alike site

By default the ticket key comes from one wallet signature over a fixed text that names the chain and the contract. Whoever gets that signature holds the key: they can claim the tickets to an address of their own. A site that imitates this one and asks for the same signature would get it. The text says where it may be signed, and a wallet shows the site that asks, but nothing stops a person from signing.

A key file made from random bytes does not depend on a signature and cannot be asked for this way; it has to be kept. The default also assumes that the wallet gives the same signature for the same text every time. Ordinary wallets do. A smart-contract wallet or a signer that splits the key between parties may not, and its owner should use a key file, because a second device would not find the tickets.

### Another page on the same web address, or someone at the computer

The site keeps the ticket key, and the keys of receiving addresses it made, in the browser's storage, unencrypted. Any script served from the same origin can read them, and so can anyone who uses the same browser profile. The public demo is served from a shared `github.io` address, where every project of the same account is the same origin. That is acceptable for test coin. A deployment with real money belongs on an origin of its own that serves nothing else.

## What narrows the guess

A claim hides among the tickets of its round, and no better than that.

- **A small or lopsided round.** If one wallet took nine of ten tickets, nine of ten claims are that wallet's. With `n` tickets of which a wallet took `k`, a claim is that wallet's with chance `k/n` before anything else is known. Every round page shows the two numbers. The opener can set both a cap per wallet and a least number of wallets, and the contract keeps to them.
- **Timing.** A claim minutes after a purchase, or the first claim after the buy, stands out. A relayer can hold a claim and send it at a random moment within a span the holder names, which takes the holder's own clock out of the chain's record. It does not hide the time from the relayer, and in a round with few claims a random moment is still one of few. The site spreads a held claim over the longest time the relayer offers up to an hour, unless the holder picks another, and offers six hours and a day to pick; the relayer's settings in this repository let it hold a claim for up to a day. What that buys is by reckoning, not measured: if all 24 claims of one part are handed over at its opening and spread evenly, each has on average 1.5 others within two minutes of it over one hour and 0.26 over six. The cost of a longer span is that the tokens arrive later, and that the relayer holds the request for longer; an hour is where the site starts because a holder who must wait half a day unasked is more likely to claim with no wait at all.

  A round can also keep its shares back for a set time after the buy, so that nobody claims in the first minutes; claims handed to a relayer before that time are spread from the moment claims open. The delay sets an earliest time and nothing else: a claim sent by hand the minute claims open stands out as before.

- **What the new address does next.** Tokens sent to the paying wallet, or coin received from it, restore the link. The observer tool looks for the first; a plain transfer of coin shows in any explorer, and the tool says that it did not look. Several tickets claimed to one address are seen to belong together.
- **An address that does nothing.** The reverse does not hold: an address that has not moved since it was paid has given an observer nothing to test, so "not tied" says little about it yet. The observer counts such addresses apart from those that have acted and are still not tied.
- **Choices that split the crowd.** Which relayer sent a claim is public, and so is whether it carried a gift of coin. If most holders use one relayer and take the gift, a claim that does neither stands apart from them. The site uses the same relayer and the same gift for everyone by default. The observer counts the claims by relayer and by gift and marks a claim whose choice few others made.
- **A fee or a gift that differs from the others'.** Both amounts are public with every claim. Where every claim of a part carries the same two amounts they say nothing; amounts that only a few claims carry set those claims apart and, if they are equal, together. The relayer here quotes one fee and one gift for a part of a round to everyone. The observer lists the pairs of fee and gift a round's claims carry and reports receiving addresses that share a pair that fewer than a third of the claims of their kind carry.
- **Addresses are not people.** The guess is counted over paying wallets. Wallets funded from one source are likely one owner, and a round of thirty wallets with one owner hides nothing among them. The observer finds the transaction that first gave each paying wallet coin, puts wallets with the same sender into one owner group, and gives the guess per group as well as per wallet.

  It says when that sender is the round's opener, its runner, a relayer of its claims or another paying wallet. A sender that is a contract or has sent a thousand transactions or more is taken for an exchange or a faucet and groups nobody; a first funding that cannot be read, or that came from inside a contract call, groups nobody either, and the report says how many wallets that leaves ungrouped.

  The grouping errs both ways: one person who funds wallets from an exchange is counted as several owners, and several people funded by one small wallet are counted as one.

- **Parts sent to one address, or claimed in one sitting.** A round that pays in parts gives each ticket several claims. Sent to one address they are seen to be one holder's; sent to separate addresses within the same minute they can be read as one sitting. The site offers a new wallet for each claim first, says so when several go to one address, and a relayer can hold each claim and send it at a moment of its own. That keeps the sitting off the chain. The relayer that holds the claims has seen it.
- **Sending the claim from the paying wallet.** The sender is public. The site warns before it.
- **Coin for fees.** An address funded from the owner's wallet is linked to it. A claim can carry a gift of coin that the relayer adds and the proof signs, so that the address can pay for its first transactions without coin from its owner. That holds only where the gift is large enough for them. The gift is paid for out of the claim and held under the limit on the fee, so on a small ticket it is cut. In round 17, with tickets of 0.0002 tBNB in three parts, it was under a quarter of what the relayer offers and did not pay for one transfer of the token, and the addresses that acted were sent more coin first. In round 21, with tickets of 0.001 tBNB, every claim carried the whole gift of 0.00002 tBNB, and the 24 addresses that moved tokens on paid from it alone, with no other coin sent to them ([The observer, run](#the-observer-run)).

## Where data goes

The chain is not the only place that learns something. This is what each party off the chain sees when someone uses the site.

| Party                                   | What it sees                                                                                                                                                                                                                                                                                                                                                                                 | What it does not see                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The page's host (a static site)         | The internet address that fetched the page. The page has no server of its own and sends nothing back to its host.                                                                                                                                                                                                                                                                            | Wallets, tickets, keys, proofs.                                                                                                                                                                                                                                                                                                                           |
| The network node the page reads through | The internet address; the connected wallet's address (its balance and allowance are read); the round being looked at.                                                                                                                                                                                                                                                                        | Which tickets are that wallet's, and where they are claimed to. The page reads all tickets of the round and all its payout events, the same requests whoever asks, and matches them against the ticket key in the browser. It never asks about one ticket's mark: that question would tell the node, before the claim, which mark belongs to this wallet. |
| The node the wallet app sends through   | The transactions the wallet sends: ticket purchases, and a claim only if it is sent from that wallet.                                                                                                                                                                                                                                                                                        | A claim sent by a relayer.                                                                                                                                                                                                                                                                                                                                |
| A relayer                               | The internet address a request came from, the request itself (round, receiving address, fee, proof), and when it arrived; so also which requests came together from one address, which makes their receiving addresses one holder's. A relayer on someone else's servers, as the Worker on Cloudflare is, shows the same to that host; a held request stays in its storage until it is sent. | The paying wallet and the ticket. A holder who wants to keep the internet address from it uses a VPN or Tor; the request is plain HTTPS.                                                                                                                                                                                                                  |
| The browser's storage                   | The ticket key (derived from a wallet signature, or a random key file), the keys of new receiving wallets made in the page until they are saved, and which tickets this browser has paid out.                                                                                                                                                                                                | Nothing leaves it. Someone with the device has what the page has: clear the site's data on a shared machine.                                                                                                                                                                                                                                              |

Two of these parties together learn more than either alone: the node a wallet sends through sees the paying wallet and its internet address, and a relayer sees the receiving address and the internet address of the request. If the same internet address is used for both and the two compare notes, they join the wallet to the address. Sending the claim from another connection, or through a VPN or Tor, breaks that join.

The relayer alone, without anyone's help, learns one thing the chain does not show: which receiving addresses were named in one sitting. For a holder who hands over every part of a ticket at once, that is every address the ticket's share goes to. It is the largest thing any single party off the chain learns, and with one relayer it is learned about every holder who uses it.

If a node does not serve a round's history, the page says so and goes by what this browser paid out itself; it still does not ask per ticket. A direct claim from the connected wallet is simulated through the node first, and that claim is public as that wallet's in any case.

## The observer, run

The list above is what we know of; `sdk/src/observer.ts` is that list as a program. Given a round and a node, and no ticket key, it reads who paid for each ticket and every payout, and tries each join in turn:

| Join                                                                                                                   | What it reads                                                                    | Result                                                                             |
| ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| The payout went to a wallet that bought tickets                                                                        | The round's payers and payout events                                             | Tied to that wallet                                                                |
| The claim was sent by a wallet that bought tickets                                                                     | The sender of each payout transaction                                            | Tied to that wallet                                                                |
| The receiving address and a paying wallet later moved the round's token between them                                   | The token's transfer events after the first payout                               | Tied to that wallet                                                                |
| The receiving address sent the token to an address that passed it on to a paying wallet                                | The token's transfer events, one step further                                    | Tied to that wallet                                                                |
| The receiving address held coin before it was paid, sent by a paying wallet                                            | The address's state before its first payout, then the block that first funded it | Tied to that wallet                                                                |
| Its first coin came from the address that also first funded exactly one paying wallet                                  | The same search, for every paying wallet                                         | Tied to that wallet; reported if it funded several                                 |
| The same address was paid in other rounds of the contract                                                              | Every ticket and payout event of the contract                                    | Only wallets that paid in all of those rounds are left; tied if that is one wallet |
| Several receiving addresses sent the token to one ordinary address                                                     | The token's transfer events                                                      | Reported: one owner, or one buyer of all of them                                   |
| The receiving address was not new, or bought tickets itself in another round                                           | State before the payout; the contract's events                                   | Reported                                                                           |
| Several tickets went to one address                                                                                    | Payouts per address against tickets per wallet                                   | Narrowed to the wallets that hold that many                                        |
| A claim sent without a relayer by some other address                                                                   | The sender                                                                       | A lead of its own, reported                                                        |
| The first payout, or a payout within an hour of the sale closing, or of claims opening where the round keeps them back | Block times                                                                      | Reported                                                                           |
| A payout within two minutes of another                                                                                 | Block times                                                                      | Reported                                                                           |
| Paying wallets whose first coin came from one sender                                                                   | The block that first funded each paying wallet                                   | Owner groups; the guess is given per group as well                                 |
| A paying wallet first funded by the opener, the runner, a relayer of the round's claims or another paying wallet       | The same search                                                                  | Reported by name                                                                   |
| The receiving address has done nothing since it was paid                                                               | Its count of sent transactions and the token's transfer events                   | Counted apart: nothing to test yet                                                 |
| A relayer, or a claim without a gift, that few of the round's claims used                                              | The relayer and the gift of every payout                                         | Reported as a lead                                                                 |
| Receiving addresses whose claims carry the same fee and gift, where few claims carry them                              | The fee and the gift of every payout                                             | Reported as a lead: likely one sitting                                             |

In a round that pays shares in parts, each part is a payout of its own and its address is a receiver of its own. The program has no join on the marks for "parts of the same ticket", because the marks of two parts of one ticket are unrelated numbers. It says so in its report. What can still put two parts together is what puts any two claims together, and one of those joins is made for this case: claims that carry the same fee and gift where fewer than a third of the claims of their kind (one relayer, one part, with or without a gift) carry them. A relayer that quotes by the moment leaves exactly that on the parts of one sitting. With the fixed quote every claim of a part carries the same amounts and the join finds nothing. An address that took several claims is counted with the fewest tickets that explain them, which is the largest number of claims of one part it took; the time clue for a part is measured from that part's opening. Private invitations add no join either: a purchase with one shows the paying wallet as any purchase does.

For every receiving address that nothing ties to a wallet it gives the best guess and how often such a guess is right: with `m` tickets on the address and `k` unclaimed-for tickets on a wallet, the wallet's weight is the number of ways to pick `m` of its `k`.

It says what it did not look at: coin that reached a receiving address from inside another contract call needs a tracing node; whether a paying wallet was active on the chain around the time of a payout, and coin sent to a receiving address after it was paid, need an index of every transaction; and nothing off the chain is seen.

The searches for an address's earlier state need a node that serves old state, and where it does not the program says so instead of reporting nothing found.

`scripts/observer-test.ts` sets it against a round of 30 wallets and 60 tickets on a copy of BNB Chain, with 25 tickets claimed to 23 addresses ([`docs/observer-crowd.json`](docs/observer-crowd.json)). Seven careless claims, one for each join in the table that ties, are each tied to their wallet. Of the sixteen addresses left, six have acted since and are not tied, and ten have done nothing.

The 30 wallets were funded so that every grouping rule is met once, and the program finds 19 owner groups, the largest with 12 of the 60 tickets; twelve wallets whose first coin has no sender to see and two funded by a busy address are left alone.

The best guess for a careful claim is right 5.7% of the time by wallet, where a blind guess among 30 wallets is right 3.3%; the gap is the wallets' unequal ticket counts, which are public. By owner group the best guess is right 22.6%, where a blind guess among 19 groups is right 5.3%; that gap is what shared funding gives away.

One claim through a second relayer, one sent directly and two without a gift are each reported as leads. Two claims are given a fee of their own by the test, the same for both, as a relayer that priced by the moment would have left on one sitting; the program reports the two receiving addresses as carrying the same rare amounts.

On the test network the same program was run on round 21, the sealed launch, whose shares were paid in three parts: none of 72 receiving addresses tied, 24 that have acted since they were paid and are still not tied, 48 that have done nothing yet, four owner groups of six wallets, and a best guess right 6.3% of the time by wallet, where a blind guess among 24 wallets is right 4.2%, and 25.0% by owner group, which is no better than a blind guess among four equal groups ([`docs/observer-launch.json`](docs/observer-launch.json), [docs/TESTNET.md](docs/TESTNET.md#round-21-the-sealed-launch)). For the 48 that have done nothing, "not tied" is no evidence yet, and the program counts them apart.

70 of the 72 claims carry one fee and one gift, so for them the amounts join nothing. Two carry another fee, and the program reports their two receiving addresses as joined to each other by amounts that only they carry; it ties neither to a paying wallet. Those two were the first two requests of the run, one wallet's parts 1 and 2, quoted within minutes of the relayer being redeployed. The most likely cause is that the relayer's previous version, which priced by what the token sold for at the moment of asking, answered those two quotes. That is an inference; it was not measured. The pair shows on the test network both things the fixed quote was written for: a fee that differs marks the claims of one sitting, and the program finds them.

The 24 that acted paid their fee from the gift alone. No script sent them coin, and for each of them the balance left and the fee paid add up to exactly what its claim paid it.

The relayer did not send all 72 by itself. It sent 61; two of its transactions, priced at nothing after the node answered a gas price of nothing, held back the last 11 until they were replaced by hand, and those 11 were then paid together ([A relayer](#a-relayer)). 67 of the 72 payouts came within two minutes of another. The 11 that landed together inflate that number, each having the 10 others beside it; among the 61 sent at the relayer's own moments it is 56.

In two earlier launches of the same shape, round 17 and round 5, none of 72 receiving addresses was tied either, and 24 acted after being paid. In both the gift was too small for a transfer on tickets of that size ([LIMITS.md](LIMITS.md)), and the 24 were first sent more coin by the wallet that holds the relayer's key, from the script that ran the claims; the relayer service itself sends no such coin, and the program does not read coin sent to an address after it was paid. In round 17 all 72 claims carried one fee and one gift, because the token's price did not move between the buy and the claims.

Apart from the two claims with a fee of their own, nothing on the chain says which of the 72 claims are parts of one ticket: the marks are unrelated, every claim went to an address of its own, and the other 70 carry the same fee and gift. The relayer that sent them knows which were handed over together. The round page runs the same program in the browser for any finished round.

What this run is, and is not. Every paying wallet, every funding wallet and every receiving address of these rounds is the author's own, and all 72 claims went through one relayer that the author runs. Nobody independent has tried to break it. The run shows what the chain records about a round of this shape; it does not show how strangers behave, and one relayer sees every claim's internet address and receiving address, and which claims came together.

In round 21 the claims were spread at random over 90 minutes from each part's opening. Three parts opening 20 minutes apart put the 61 payouts that kept their moments into an hour and 41 minutes, which is dense: 56 of the 61 came within two minutes of another, and the program reports each of them. In round 17, with 55 minutes, it was 70 of 72, and in round 5, with 50 minutes, 66 of 72. A real round would want a longer spread and more than one relayer. The site spreads a held claim over the longest time the relayer offers up to an hour unless the holder picks longer, and offers six hours and a day; neither of those longer spans has been run on the test network.

## How anyone checks a round

- The contract is the only actor. It has no owner, no upgrade path and no pause. A round's terms are fixed when it opens; the one thing that can change afterwards is that the opener of a round with invited wallets or private invitations adds to the list while tickets are sold.
- Every ticket is readable from the contract (`ticketsOf`). The site rebuilds the round's tree in the browser and compares the root with the one proofs are checked against.
- One ticket, one payout. Every spend proof carries a nullifier that is the same for the same ticket in the same round and says nothing about the ticket. The contract refuses one it has seen.
- A proof is bound to what it pays. It signs the action, the recipient, the relayer, the fee and the gift, for one round of one contract on one chain.
- The buy either meets the price limit for every ticket or does not happen.
- The invited wallets of a round are in its `Invited` events, and `isInvited` answers for any wallet. Its private invitations are in its `InvitedPrivately` events and in `invitationsOf`; the audit rebuilds their tree and compares its root with the contract's (`invitationTreeOf`).
- In a round that pays in parts, `partShare` gives what each part pays and `partSpent` how many tickets have claimed it. The audit checks that the parts add up to the whole share and that no part was paid to more tickets than were sold.
- What the contract owes is added up over all rounds, per asset, and set against what it holds.
- `sdk/src/audit.ts` does the same from a script.

## Misuse

Shoal hides who holds what a round bought. That serves a buyer who does not want to be followed, and it would serve someone with something to hide from the public as well. The two cases that matter are stated here as an opponent would state them.

### An insider launch

A team launches a token sealed and takes the tickets of its opening round with wallets of its own. After the buy it holds the whole first buy at addresses nobody can tie to it, and sells into the public as trading opens. No explorer shows "the creator sold".

Three things stand against it.

**Rules the token enforces.** The SealedOpening module names a round as the opening round only if the round's own terms meet all of these (`nameOpeningRound`, `meetsOpeningRules`):

- at least 10 different wallets must take tickets, or the round does not buy;
- no wallet may take more than a tenth of the fewest tickets the round buys with, so no wallet holds more than a tenth of a round that buys;
- a ticket's share is released in two or more equal parts, the last no sooner than an hour after the buy;
- the last moment the round's buy can be made is no later than the end of the seal, so the round cannot buy once the token is open to everyone.

The module reads the terms from Shoal, which fixes them when the round is opened and holds every purchase and the buy to them. A round that does not meet them cannot be named, and a round that is not named cannot make the first buy. The numbers are constants in the module's code. No key changes them or lets a round past them.

**A public record of who paid.** Which wallets paid for tickets, and for how many each, is public in every round, and so is where each wallet's first coin came from. The observer groups paying wallets by that source. The round's page says how many wallets paid and how many tickets the opener's own wallet took. Ten wallets funded from one source read as one owner to anyone who looks.

**One price, and no way in ahead of the round.** Insiders in the round pay what everyone in it pays. A second round of the opener's cannot buy first, and nor can a wallet.

Why these numbers. The wallet floor and the share ceiling are one bound seen from two sides: if no wallet may hold more than a tenth, a round needs ten. Ten is few enough for a small honest launch to find, and enough that "one wallet took the launch", or three, is ruled out by the contract and not by a promise. An hour is short. It keeps part of every ticket, half of it where shares come in two parts, out of the first hour of trading, which is when a new token on a bonding curve is most easily moved. A launchpad that lists the module can build it with larger numbers; they are four constants.

What remains:

- **Wallets are not people.** A team that prepares ten wallets with unrelated funding passes every rule, and the observer counts ten owners. The rules make an insider launch cost ten funded wallets and leave them on the record. They do not make it impossible, and nothing on a chain without identities can.
- **The opener writes the list, unless the token is bound to a roster.** Where the round is by invitation and the list is the opener's own, the ten can all be the opener's. The rules apply all the same; the list adds nothing against its own author. A launch bound to a roster, below, takes the list out of the opener's hands.
- **The sale is not tied to the purchase.** Once shares are released, an insider sells from addresses that nobody can tie to the wallets that paid. On an ordinary launch the wallet that bought first is the wallet seen selling. Here the public knows who paid for the first buy and how concentrated it was, and does not know which of them has sold.

**A list the opener does not write: a roster.** A token can be bound, when it is created and for good, to a roster: a list of members kept on the `Rosters` contract by an address that is not the opener's. A member is an invitation code, the public part of a key a person made; it names no wallet. The module then names a round as the opening round only if the round's list is that roster's as it stands at the naming, every member and in order, with no wallet invited by address beside it; only if the round has as many tickets as every member taking the limit for one wallet; and only if its tickets stay on sale for ten minutes or more from the naming. It reads the list again inside the round's buy. So:

- the opener cannot leave a member out. A round that carries the roster as it was earlier, without the members added since, is refused; so is a round with too few tickets for all of them, where the quick would leave the rest without; so is a round whose sale would close before members can act. What the opener still chooses is the moment: a member whom the keeper adds after the round is named is not in this launch, and ten minutes is the least time the sale lasts, not a promise that every member is awake for it;
- the opener cannot put a wallet or a code of their own into the opening round. A code added after the round was named changes the list, the Core then refuses the round's buy, the round fails and every ticket is paid back;
- each member takes tickets from one wallet, up to the round's limit per wallet, whichever wallet they pay from. The rule of a tenth then counts members of the roster, not wallets;
- the chain does not learn which member a paying wallet is: the wallet proves that it holds the key of one of the roster's codes and no more;
- who keeps the roster, and how many members it has, is public before anyone pays, on the token's module and on the round's page. The module refuses a roster kept by the opener's own address.

What a roster does not do:

- **It moves the trust to the keeper.** A keeper who lists ten codes of their own, or of the opener's, has made the same insider launch one step removed. The module checks that the keeper's address is not the opener's address; it cannot check that they are different people. A roster is worth what its keeper is worth: a launchpad's list of its verified users, a community's list of its members. A roster opened the day before the launch by an unknown address should be read as the opener's own.
- **A code is not a person either.** The keeper decides what it takes to get a code onto the roster. One person with two codes on it counts twice.
- **A roster only grows.** The keeper cannot take a member off, and a launch bound to a roster carries what the roster held when its round was named and nothing added later.
- **The keeper learns who sent which code,** as the opener of a round with private invitations does; the keeper does not learn from the chain which code a paying wallet used.

### Coin passed through a token of one's own

Someone creates a token, opens a round for it, pays for the tickets from wallets whose coin they want to lose the origin of, lets the round buy, claims the tokens to new addresses and sells them back to OpenFour. Coin went in from the paying wallets; coin comes out at the new addresses. The cost is OpenFour's trading fee twice and a relayer's fee.

What that gets, and what it does not:

- **The group stays tied.** The token's curve holds what the round paid in. If nobody else bought the token, every coin a seller takes out of that curve is the payers' coin, and anyone can see it: "the sellers of this token" and "the payers of this round" are tied by the chain itself. Hidden is only which payer stands behind which seller. If every payer is one person, nothing is hidden at all. Following value through the curve marks every address that sold.
- **The crowd is the whole protection, and a token of one's own has none.** A claim hides among other people's tickets. Someone who holds every ticket hides among their own.
- **Shoal pays out the token, not the coin.** What leaves a round for a new address is the token it bought, apart from a ticket's small unspent remainder and a gift of coin for fees. Turning it back into coin is a public sale on OpenFour by that address.
- **A failed round moves nothing.** It pays every ticket back to the wallet that paid for it and to no other address.
- **The rules above cover sealed launches only.** A plain round for a token that already trades needs two tickets and no more, and one wallet can hold both. Such a round on a token of one's own passes coin through as described, with the group tied as described.

A relayer can refuse what it is not allowed to serve. A deployment that needs more runs a relayer that screens the paying wallets and a site that lists only rounds it has checked. The contract leaves room for both; neither is built.

### Smaller cases

- **A disclosure in the wrong hands** shows its link for good and lets the reader make backer passes from that ticket. Nothing can be taken with it.
- **Passes are per ticket, not per person.**

## Reviews so far

The round contract has tests and five adversarial reviews made during the hackathon, and no external audit. What they found and what was done is in [SECURITY_REVIEW.md](SECURITY_REVIEW.md).
