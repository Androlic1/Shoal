# Limits

What Shoal does not do, or does only under conditions. The threat model is in [THREAT_MODEL.md](THREAT_MODEL.md).

## The contract

- **Not audited.** Semaphore's circuit and verifier are; the round contract has tests and reviews made during the hackathon.
- **Tokens that cannot be transferred wallet to wallet** before they graduate cannot be paid out. OpenFour's standard preset allows transfers. Do not open a round for a token whose preset locks them: its buy would succeed and its claims would fail until the token graduates.
- **The round's buy can be traded around, within the price limit.** Anyone may make the buy, so without further care a contract can buy, make the round's buy and sell, all in one transaction, and keep what the price limit leaves room for. A round can name a runner: for the first five minutes after the sale closes only that address may make the buy. A relayer that is the runner and hands its transaction only to a private endpoint (`RUN_BUYS`, `PRIVATE_RPC_URL`) leaves nothing to see before the block and no way to wrap the buy. What is left then: someone can still buy before the sale closes and sell after the round's buy, in separate transactions, or push the price past the limit for the runner's five minutes and wrap the buy afterwards. Both cost the trader a position held across blocks, and the price limit bounds what they cost the round, so the limit is the protection that always holds: a round should set it close to the quote. Whoever runs the relayer chooses the endpoint and trusts it not to leak. If the runner does nothing for five minutes, anyone may make the buy, as in a round without one. A launch made with the SealedOpening module has nobody in front of its opening round either way.
- **Directly behind the opening round's buy anyone can buy.** The seal ends inside the transaction that makes the opening round's buy. Whoever sends that transaction can buy on OpenFour in the same transaction right after the round, for any amount, and so can the next transaction in the block. Such a buyer pays a higher price than the round, in public, from its own address. The module does not limit trades after the opening buy. OpenFour's Core would hold a trade to a largest amount the module names, but only per trade; the same buyer can trade again, so a cap there would bound nothing and none is built.
- **Early-buy limits.** Where a token limits how much one address may buy early, the round is one address and may be refused. The round then fails and pays back.
- **Rounding.** A ticket's share is the tokens bought divided by the number of tickets, rounded down: `tokensPerTicket = bought / tickets`. What the division leaves over, `bought % tickets`, is fewer smallest units of the token than the round has tickets, so at most 4,094 units (with 18 decimals, under 0.000000000000005 of a token for the whole round). It stays in the contract for good; no function pays it out and nobody can take it. The coin OpenFour did not spend is divided the same way, with the same bound. Paying a share in parts loses nothing more: the last part is the share less the parts before it.
- **Sizes.** 2 to 4,095 tickets a round; up to 32 tickets a call; tickets sold for up to 30 days; the buy within 10 minutes to 7 days after; claims kept back for at most 30 days after the buy; a share in at most 8 parts, the last no more than 365 days after the first; at most 300 wallets invited by address in one call and 100 private invitations in one call; at most 4,095 private invitations a round; a relayer's fee at most 10% of a payout, counted per part.
- **A paying wallet that cannot receive.** A failed round pays each ticket back to the wallet that paid for it and to no other address. If that wallet is a contract that cannot receive the coin, or the asset the round is paid in, its refund fails with `TransferFailed` and its tickets stay in the contract until it can. Pay for tickets from a wallet that can be paid.

## Rounds paid in another asset

- Tickets are paid in what OpenFour prices the token in. The round does not choose.
- **An asset that delivers less than was sent**, or whose balances change by themselves, does not fit: a ticket that arrives short is refused.
- **An asset whose issuer can freeze holders** can freeze the contract's balance of it. Rounds in other assets are not affected.
- **Relayers.** A relayer that charges for gas does not serve these rounds, and the relayer in this repository adds no gift of coin to a claim there, because it prices both by what a sale on OpenFour pays and that is then in the other asset. This is the relayer's rule, not the contract's: the contract itself would pay a gift on such a claim. Claims are sent from a wallet, or through a relayer that takes its fee in the token without charging for gas, as the one on the test network does.
- **Allowing.** The wallet allows Shoal to take exactly the price of the tickets it is buying, one transaction before the purchase.

## The per-wallet limit

It counts tickets per paying address. Someone with many funded wallets gets past it; each of those wallets is seen buying.

## Invited wallets, by address

- **Addresses, not people.** An invitation is for an address. One person can be invited under several, and the contract cannot tell.
- **Public.** The list is in the round's `Invited` events and anyone can read it. It says who could take a ticket; who did is public as well.
- **Cannot be shortened.** The opener can add wallets until the sale closes, their own included, and cannot remove one. A round opened for everyone cannot be closed to a list later.
- **An exact list can fail the round.** A round with a least number of wallets must invite at least that many. If it invites exactly that many and one does not come, the round fails and pays back.

## Private invitations

- **What is hidden.** The round lists a commitment for each invitation, a number that names no wallet. A wallet that takes tickets with one proves that it holds the key of one of the listed commitments without showing which. The chain then shows that this wallet paid and that an invitation was used; it does not show which listed commitment it was, and nobody can tell from the list which wallets were invited.
- **What the opener still knows.** The opener received each code from a person, so the opener knows which person holds which code. The opener does not learn from the chain which code a paying wallet used, or whether a given person came at all, unless only one invitation was given out or all of them were used.
- **Invitations, not people.** An invitation is a key. Whoever holds the key can use it, so an invited person can hand the invitation on, or use it from a wallet of someone else's. The contract counts invitations and wallets, not people.
- **One wallet per invitation.** The first wallet to use an invitation in a round is the only one that can use it again there, and it can hold no more than the round's limit per wallet. The mark that enforces this is public (`InvitationUsed`); it is the same for every use of one invitation in one round and different in every other round, so it does not link a person across rounds.
- **The same code in every round.** A wallet's invitation code comes from its ticket key and is the same for every round on one deployment. Two openers who compare their lists see that the same code is on both, and each knows whom they got it from. Someone who wants a different code for a different opener uses another wallet to make it.
- **A round with a list stays a round with a list.** Private invitations can be added until the sale closes and cannot be taken back. A round opened for everyone cannot be closed later. A wallet named by address buys without a proof; the two kinds of list can be used together, and the least number of wallets must not be larger than both lists together.
- **Cost.** Listing an invitation costs the opener about 110,000 gas, so 100 in one transaction is about 11 million gas; longer lists go in several transactions, which the SDK and the site split by themselves. A purchase with an invitation costs the buyer the check of one proof more than a plain purchase, roughly 300,000 gas.
- **The proof is made in the browser** and takes a few seconds. It names the paying wallet and the tickets being bought, so a proof seen before it is mined cannot be used by another wallet or for other tickets.
- **Losing the key.** The invitation key comes from the same signature as the ticket key. A person who made the code with one wallet and wants to pay from another must carry the invitation's key across; the Invitations page shows it on request. Whoever sees that key can use the invitation.

## Shares paid in parts

- A round can pay each ticket's share in 2 to 8 equal parts: the first when claims open, the next ones a fixed time apart, the last at most 365 days after the first. The schedule is fixed when the round opens and is the same for every ticket.
- **Each part is a claim of its own**, with its own proof and its own mark, and can go to its own address. Nothing on the chain says that two claims are parts of one ticket. What a holder does afterwards can still say it: parts sent to one address, or moved together later, belong together for anyone who looks. The site offers a new wallet for each claim first.
- **More claims, more fees.** Every part pays its own network fee or its own relayer fee. A relayer that charges for gas, or adds coin for fees to a new address, takes the same amount from a part as it would from a whole share, so it is a larger portion of a small part; the site states the fee in tokens and as a percentage before the claim is made, and the contract refuses a fee over 10% of the part. Where a part is too small for the relayer's cost, the relayer refuses and the part is claimed from a wallet. The gift is held within the same limit, so with very small tickets split in parts it can be too little coin to pay for the new address's first transfer; the address then needs coin from somewhere else, and that transfer is public.
- **How small is too small for the gift.** The relayer charges the gift at the price the round bought at, with a quarter on top, and its own 1% comes first, so 9% of what a part cost is left for the gift. One transfer of a token costs about 65,000 gas, which is 0.0000065 BNB at the test network's 0.1 gwei. A part must have cost about 0.00009 BNB for a gift that pays for one such transfer, and about 0.00028 BNB for the whole gift of 0.00002 BNB that the test network's relayer offers. With shares in three parts that is a ticket of about 0.00027 BNB and 0.00083 BNB. Round 17 used tickets of 0.0002 BNB in three parts; its gift was cut to 0.0000047 BNB and did not pay for a transfer.
- **Nobody claims for the holder.** A part that has opened waits in the contract until its ticket's key claims it; there is no deadline and nothing lapses. The keys must be kept for as long as the release runs.
- **Relayers hold a claim for at most 35 days ahead.** A claim for a part that opens later than that is refused when it is handed over, and is made nearer its time.
- **A disclosure opens the whole ticket.** A ticket's disclosure shows where every part went, and can be made only once every part of it is claimed: the secret it reveals would otherwise let anyone claim the rest.
- **A backer pass says nothing about parts.** It proves a ticket of the round, whether or not any part of it has been claimed.
- The contract counts claims per part and refuses to pay any part to more tickets than the round sold, whatever a proof says.

## Claims that open later

- The delay is at most 30 days and is fixed when the round opens. It counts from the buy, not from the close. In a round that pays in parts it is the time of the first part.
- It sets the earliest time of a claim and no latest. A claim sent by hand the minute claims open shows its time like any other; only a claim held by a relayer and sent at a moment of the relayer's choosing does not.
- It delays nothing else. A failed round pays back at once, a backer pass can be made at once, and holders can sell as soon as they have claimed.
- A relayer that is asked to send a claim at once before claims open refuses it and names the time.

## Privacy

- A claim hides among its round's tickets and no better. Small or lopsided rounds hide little. A round can require a least number of different wallets, and the contract then refuses to buy below it. Such a round must also cap the tickets per wallet tightly enough that fewer wallets cannot take every ticket; otherwise one wallet could fill the round, fail it and be paid back in full. That number counts paying addresses: one person with several funded wallets counts several times, as with the per-wallet limit.
- How many tickets a wallet took is public.
- A relayer sees the internet address a claim comes from, and when a claim it holds for later reached it. Claims handed over in one sitting reach it together from one internet address, so it can tell that their receiving addresses belong to one holder. The site hands over all parts of a ticket this way.
- **The relayer's fee and gift are public with every claim.** The relayer in this repository names the same fee and gift to everyone for one part of one round, so the amounts say nothing. A relayer that priced them by the moment would mark the claims of one sitting with equal amounts; the observer looks for that.
- **A relayer serves a gift only while the token holds its price.** Its quote does not follow the price, so it refuses a claim with a gift once a share sells for less than about four fifths of what the round paid. The claim can still be made without the gift, or from a wallet.
- The Node relayer holds requests in memory. If it stops before sending one, that request is gone; the ticket is unspent and can be claimed again. The Worker keeps a held request in its storage until it is sent or dropped, so whoever runs it can read the recipient of a claim it has not sent yet. The fee of a request does not change while it is held, but the relayer checks again when it sends that the tokens it takes still sell for the coin it lays out; if the token has fallen too far by then it does not send, and the claim is made again without the gift or from a wallet. The relayer inside the page, used only where no relayer address is set, sends only while the page is open.
- What the receiving address does afterwards can undo everything.
- **The observer's owner groups are a reading of first funding and nothing more.** Wallets whose first coin came from one sender are grouped. A sender with fewer than a thousand transactions that serves several people merges them into one owner wrongly; an owner who funds wallets through an exchange or another busy address is not grouped at all; and coin that arrived from inside a contract call has no sender the program can see without a tracing node. The guess by owner group is therefore neither an upper nor a lower bound on what a determined analyst could reach.
- **A receiving address that has done nothing has not been tested.** The observer reports such addresses apart. A round whose receivers are all still shows the mechanism and not the outcome.

## The SealedOpening module

- It relies on what today's OpenFour Core passes to a trade module as the trader. The Core can be upgraded by its owner.
- It is registered on a developer-owned OpenFour on the test network. On BNB Chain, OpenFour registers modules after its own review.
- If the opening round never buys, the launch opens by itself when the sealed time ends, at most 14 days after creation.
- Once the opening round has bought, the launch stays open even if every buyer sells back.
- One round makes the first buy: the one the opener named on the module. It is named once, while that round still sells, and cannot be changed, so a mistake in the round's terms cannot be mended by opening another: if the named round fails, the token stays shut until the sealed time ends and then opens to everyone, with no pooled first buy. An opener should check the round before naming it, and choose a sealed time no longer than they would accept in that case.
- Until the opener names a round, nothing can buy. The module does not force the opener to name one; a buyer should see the round named on its page before paying into it.
- While sealed, sells are refused as well as buys. The module works with the one Shoal contract fixed in its code; a new Shoal deployment needs a new module.
- The module decides which round makes the first buy, and names a round only if its terms meet three rules: at least 10 different wallets, no wallet above a tenth of the fewest tickets the round buys with, and shares released in two or more parts with the last an hour or more after the buy. A fourth rule is about time: the last moment the round's buy can be made must be no later than the end of the seal. The numbers are constants of the module; a launch that wants stricter ones needs a module built with them.
- **The rules count wallets, not people.** Who may take tickets within those rules is still the opener's choice, by the round's terms and its invitations, and nothing stops the opener from being among them, under ten wallets if it prepares ten. The wallets that paid, their tickets and their first funding are public, which is what a buyer has to go by. The round's page says how many tickets the opener's own wallet took; it cannot say which other wallets are the opener's.
- **No third party vouches for the wallets.** The module has no slot for a list set by someone other than the opener, such as a launchpad's own allowlist. That is the mechanism that would answer an opener with ten wallets, and it is not built.
- **The opener can still have an open launch.** An opener who names no round, or a round that will not fill, gets a token that opens to everyone when the sealed time ends. That moment is fixed at creation and public. The module promises a pooled first buy only if the named round buys.
- **Tokens launched before the rules.** The first sealed token on the test network was created with the module as it was before the rules on wallets and shares, and the second, REEF, with the module as it was before the rule on time. The site reads both as sealed launches, says of the first that its opening round was not held to the rules, and shows for any opening round whether its buy had to be made before the seal ended. REEF's round 17 could have been bought for 401 seconds after its seal ended; it bought seven minutes after it was named, 53 minutes before the seal ended.
- A small launch that cannot find ten wallets cannot use the module: its named round would fail, and the token would open to everyone when the sealed time ends.

## Evidence and relayers

- **The test-network evidence is the author's own.** Every paying wallet, funding wallet and receiving address in the rounds listed in [docs/TESTNET.md](docs/TESTNET.md) belongs to the author, and every claim went through one relayer that the author runs. No independent party has tried to tie the claims.
- **One relayer.** There is no second, independently run relayer. Whoever runs the one relayer sees the internet address and the receiving address of every claim sent through it, and a claim through any other relayer would stand apart. Not built.
- **No Tor or onion endpoint.** The relayer is reached over the ordinary web. A holder who does not want it to see an internet address has to bring a VPN or Tor themselves. Not built.
- **Claims held for a random moment are still few.** In the sealed launch on the test network the claims were spread at random over 55 minutes from each part's opening, and 70 of 72 payouts still came within two minutes of another: three parts opening 20 minutes apart put 72 payouts into an hour and a half. The spread a holder picks should be long against the number of claims. On the site a claim handed to a relayer service is held for a random moment by default, within the longest time the relayer offers up to an hour; a holder can pick six hours or a day, another time, or send it at once. A longer span hides more and makes the holder wait longer, and the site starts at an hour because few would wait longer unasked.

## The site and the demo

- On a test network the site carries demo wallets whose keys are published in the page, and uses a hosted relayer run by the author on a free plan, which may be slow or stop. On a network with real coin there are no demo wallets.
- The test dollar on the test network is a stand-in that anyone can mint.
- Creating a sealed token from the site works where a relayer holds the key that the network's OpenFour Core takes creations from, which is possible on a developer-owned test set only. Such a token is created with the amounts of the deployment's first sealed token, priced in the network's coin, and a few an hour for one address. On OpenFour's own set a creation needs OpenFour's signature, and the guide says so.
- The local setup and most tests run on a private copy of BNB Chain. OpenFour there is the deployed OpenFour; only the coin is not real.
