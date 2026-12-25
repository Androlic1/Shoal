# Limits

What Shoal does not do, or does only under conditions. The threat model is in [THREAT_MODEL.md](THREAT_MODEL.md).

## The contract

- **Not audited.** Semaphore's circuit and verifier are; the round contract has tests and reviews made during the hackathon.
- **Tokens that cannot be transferred wallet to wallet** before they graduate cannot be paid out. OpenFour's standard preset allows transfers. Do not open a round for a token whose preset locks them: its buy would succeed and its claims would fail until the token graduates.
- **The round's buy can be traded around, within the price limit.** Anyone may make the buy, so without further care a contract can buy, make the round's buy and sell, all in one transaction, and keep what the price limit leaves room for. A round can name a runner: for the first five minutes after the sale closes only that address may make the buy. A relayer that is the runner and hands its transaction only to a private endpoint (`RUN_BUYS`, `PRIVATE_RPC_URL`) leaves nothing to see before the block and no way to wrap the buy. What is left then: someone can still buy before the sale closes and sell after the round's buy, in separate transactions, or push the price past the limit for the runner's five minutes and wrap the buy afterwards. Both cost the trader a position held across blocks, and the price limit bounds what they cost the round, so the limit is the protection that always holds: a round should set it close to the quote. Whoever runs the relayer chooses the endpoint and trusts it not to leak. If the runner does nothing for five minutes, anyone may make the buy, as in a round without one. A launch made with the SealedOpening module has nobody in front of its opening round either way.
- **Early-buy limits.** Where a token limits how much one address may buy early, the round is one address and may be refused. The round then fails and pays back.
- **Rounding.** A pot's tokens divide by the number of tickets. The remainder, less than one smallest unit per ticket, stays in the contract.
- **Sizes.** 2 to 4,095 tickets a round; up to 32 tickets a call; tickets sold for up to 30 days; the buy within 10 minutes to 7 days after; claims kept back for at most 30 days after the buy; at most 300 wallets invited in one call; a relayer's fee at most 10% of a payout.
- **A paying wallet that cannot receive.** A failed round pays each ticket back to the wallet that paid for it and to no other address. If that wallet is a contract that cannot receive the coin, or the asset the round is paid in, its refund fails with `TransferFailed` and its tickets stay in the contract until it can. Pay for tickets from a wallet that can be paid.

## Rounds paid in another asset

- Tickets are paid in what OpenFour prices the token in. The round does not choose.
- **An asset that delivers less than was sent**, or whose balances change by themselves, does not fit: a ticket that arrives short is refused.
- **An asset whose issuer can freeze holders** can freeze the contract's balance of it. Rounds in other assets are not affected.
- **Relayers.** A relayer that charges for gas does not serve these rounds, and the relayer in this repository adds no gift of coin to a claim there, because it prices both by what a sale on OpenFour pays and that is then in the other asset. This is the relayer's rule, not the contract's: the contract itself would pay a gift on such a claim. Claims are sent from a wallet, or through a relayer that takes its fee in the token without charging for gas, as the one on the test network does.
- **Allowing.** The wallet allows Shoal to take exactly the price of the tickets it is buying, one transaction before the purchase.

## The per-wallet limit

It counts tickets per paying address. Someone with many funded wallets gets past it; each of those wallets is seen buying.

## Invited wallets

- **Addresses, not people.** An invitation is for an address. One person can be invited under several, and the contract cannot tell.
- **Public.** The list is in the round's `Invited` events and anyone can read it. It says who could take a ticket; who did is public as well.
- **Cannot be shortened.** The opener can add wallets until the sale closes, their own included, and cannot remove one. A round opened for everyone cannot be closed to a list later.
- **An exact list can fail the round.** A round with a least number of wallets must invite at least that many. If it invites exactly that many and one does not come, the round fails and pays back.

## Claims that open later

- The delay is at most 30 days and is fixed when the round opens. It counts from the buy, not from the close.
- It sets the earliest time of a claim and no latest. A claim sent by hand the minute claims open shows its time like any other; only a claim held by a relayer and sent at a moment of the relayer's choosing does not.
- It delays nothing else. A failed round pays back at once, a backer pass can be made at once, and holders can sell as soon as they have claimed.
- A relayer that is asked to send a claim at once before claims open refuses it and names the time.

## Privacy

- A claim hides among its round's tickets and no better. Small or lopsided rounds hide little. A round can require a least number of different wallets, and the contract then refuses to buy below it. Such a round must also cap the tickets per wallet tightly enough that fewer wallets cannot take every ticket; otherwise one wallet could fill the round, fail it and be paid back in full. That number counts paying addresses: one person with several funded wallets counts several times, as with the per-wallet limit.
- How many tickets a wallet took is public.
- A relayer sees the internet address a claim comes from, and when a claim it holds for later reached it.
- The Node relayer holds requests in memory. If it stops before sending one, that request is gone; the ticket is unspent and can be claimed again. The Worker keeps a held request in its storage until it is sent or dropped, so whoever runs it can read the recipient of a claim it has not sent yet. A fee quoted when the request was handed over may no longer cover the relayer's cost when it sends, and then it does not send. The relayer inside the page, used only where no relayer address is set, sends only while the page is open.
- What the receiving address does afterwards can undo everything.
- **The observer's owner groups are a reading of first funding and nothing more.** Wallets whose first coin came from one sender are grouped. A sender with fewer than a thousand transactions that serves several people merges them into one owner wrongly; an owner who funds wallets through an exchange or another busy address is not grouped at all; and coin that arrived from inside a contract call has no sender the program can see without a tracing node. The guess by owner group is therefore neither an upper nor a lower bound on what a determined analyst could reach.
- **A receiving address that has done nothing has not been tested.** The observer reports such addresses apart. A round whose receivers are all still shows the mechanism and not the outcome.

## The SealedOpening module

- It relies on what today's OpenFour Core passes to a trade module as the trader. The Core can be upgraded by its owner.
- It is registered on a developer-owned OpenFour on the test network. On BNB Chain, OpenFour registers modules after its own review.
- If the opening round never buys, the launch opens by itself when the sealed time ends, at most 14 days after creation.
- Once the opener's round has bought, the launch stays open even if every buyer sells back.
- While sealed, sells are refused as well as buys. The module works with the one Shoal contract fixed in its code; a new Shoal deployment needs a new module.
- The module decides who makes the first buy: the round of the opener it was created with. Who may take tickets in that round is the opener's choice, by the round's terms and its invitations.

## The site and the demo

- On a test network the site carries demo wallets whose keys are published in the page, and uses a hosted relayer run by the author on a free plan, which may be slow or stop. On a network with real coin there are no demo wallets.
- The test dollar on the test network is a stand-in that anyone can mint.
- The local setup and most tests run on a private copy of BNB Chain. OpenFour there is the deployed OpenFour; only the coin is not real.
