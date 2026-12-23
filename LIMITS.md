# Limits

What Shoal does not do, or does only under conditions. The threat model is in [THREAT_MODEL.md](THREAT_MODEL.md).

## The contract

- **Not audited.** Semaphore's circuit and verifier are; the round contract has tests and reviews made during the hackathon.
- **Tokens that cannot be transferred wallet to wallet** before they graduate cannot be paid out. OpenFour's standard preset allows transfers. Do not open a round for a token whose preset locks them: its buy would succeed and its claims would fail until the token graduates.
- **A buy sent through the public mempool can be front-run within the price limit.** A relayer can make the buy and hand it only to a private transaction endpoint (`RUN_BUYS`, `PRIVATE_RPC_URL`), which removes this and needs nothing from the contract; whoever runs the relayer chooses the endpoint and trusts it not to leak. A launch made with the SealedOpening module has nobody in front of its opening round either way.
- **Early-buy limits.** Where a token limits how much one address may buy early, the round is one address and may be refused. The round then fails and pays back.
- **Rounding.** A pot's tokens divide by the number of tickets. The remainder, less than one smallest unit per ticket, stays in the contract.
- **Sizes.** 2 to 4,095 tickets a round; up to 32 tickets a call; tickets sold for up to 30 days; the buy within 10 minutes to 7 days after; a relayer's fee at most 10% of a payout.

## Rounds paid in another asset

- Tickets are paid in what OpenFour prices the token in. The round does not choose.
- **An asset that delivers less than was sent**, or whose balances change by themselves, does not fit: a ticket that arrives short is refused.
- **An asset whose issuer can freeze holders** can freeze the contract's balance of it. Rounds in other assets are not affected.
- **Relayers.** A relayer that charges for gas does not serve these rounds, and a claim cannot carry a gift of coin there, because what a sale on OpenFour pays is then in the other asset. Claims are sent from a wallet, or through a relayer that takes its fee in the token without charging for gas, as the built-in one on the test network does.
- **Allowing.** The wallet allows Shoal to take exactly the price of the tickets it is buying, one transaction before the purchase.

## The per-wallet limit

It counts tickets per paying address. Someone with many funded wallets gets past it; each of those wallets is seen buying.

## Privacy

- A claim hides among its round's tickets and no better. Small or lopsided rounds hide little. A round can require a least number of different wallets, and the contract then refuses to buy below it. That number counts paying addresses: one person with several funded wallets counts several times, as with the per-wallet limit.
- How many tickets a wallet took is public.
- A relayer sees the internet address a claim comes from.
- What the receiving address does afterwards can undo everything.

## The SealedOpening module

- It is registered on a developer-owned OpenFour on the test network. On BNB Chain, OpenFour registers modules after its own review.
- It guards buys only. Sells are always allowed.
- If the opening round never buys, the launch opens by itself when the sealed time ends, at most 14 days after creation.
- While sealed, sells are refused as well as buys. The module works with the one Shoal contract fixed in its code; a new Shoal deployment needs a new module.

## The site and the demo

- On a test network the site carries demo wallets and a built-in relayer whose keys are published in the page. On a network with real coin neither exists.
- The test dollar on the test network is a stand-in that anyone can mint.
- The local setup and most tests run on a private copy of BNB Chain. OpenFour there is the deployed OpenFour; only the coin is not real.
