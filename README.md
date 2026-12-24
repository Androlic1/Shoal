# Shoal

Buy an OpenFour token together, in one buy, at one price. Then take your share to any address with a zero-knowledge proof that says "one of this round's tickets" and never which.

Built for the Four.meme track, "Private Moves, Public Memes", of the BNB Chain Privacy Hackathon.

[![checks](https://github.com/Androlic1/shoal/actions/workflows/check.yml/badge.svg)](https://github.com/Androlic1/shoal/actions/workflows/check.yml)

- Live site: https://androlic1.github.io/Shoal/ (BNB Chain testnet; no wallet needed, press **Live demo**)
- Demo video: _added at submission_
- Contract: [`0x3df0037379314d2722f25da77d269f43872d44f2`](https://testnet.bscscan.com/address/0x3df0037379314d2722f25da77d269f43872d44f2) on BNB Chain testnet, see [On BNB Chain testnet](#on-bnb-chain-testnet)

![The live demo after a run: the wallets that paid on one side, the addresses that hold the token on the other](docs/demo.jpg)

### In one minute

1. Open the live site and press **Live demo**. Three demo wallets take tickets, the round buys once on OpenFour, and the shares are claimed to new addresses through a relayer. It ends with two lists side by side: the wallets that paid and the addresses that hold. Nothing joins them. No wallet extension is needed.
2. Open round 5. It is the opening round of a token launched with our OpenFour trade module: [its buy](https://testnet.bscscan.com/tx/0x5de8d389d70ccab5ceb9fb77adb02706fbe759fa16dc55aee089a72b9b64989c) was the first buy of that token, and OpenFour refused everyone who tried before it.
3. Open round 16 and press **Try to join the two lists**. Twenty-four wallets took its 48 tickets, each wallet at most three; a runner that was neither the opener nor a buyer made the buy on OpenFour inside a price limit set from OpenFour's own quote; and twelve tickets were then claimed to new addresses through a separate relayer service, which held each claim and sent it at a moment of its own choosing, between 8 and 95 minutes after the close. The page plays the observer with public data only: it ties none of the twelve to a wallet, and its best guess is right 6.3% of the time, where a blind guess is right 4.2%. It also marks what weakens a claim: eight of the twelve were paid within an hour of the close. What it found is in [`docs/observer-round16.json`](docs/observer-round16.json). Round 15 is an earlier run of the same size and is kept as the weaker case: there the opener's own key was the relayer and the twelve claims went out within a minute of each other, both of which the observer now reports as clues ([`docs/observer-round15.json`](docs/observer-round15.json)).
4. Press **Run the checks** on any round page. The browser rebuilds the round from the contract and reckons what the contract owes against what it holds.

### Where to look, by judging criterion

| Criterion (weight)             | What there is                                                                                                                                                                                                                                                                                                                                                                                           | Where                                                                                                                                                                                                                                                |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Privacy and threat model (30%) | Who sees what, by observer; the difference between hiding an amount and hiding a holder; a threat model by attacker; what can still give a holder away; an observer tool that tries to join payers to holders from public data, run on a testnet round of 24 wallets; every threat with the test that shows it stopped; four independent reviews with every finding and what was done                   | [Privacy model](#privacy-model), [THREAT_MODEL.md](THREAT_MODEL.md), [docs/THREAT_TESTS.md](docs/THREAT_TESTS.md), [LIMITS.md](LIMITS.md), [SECURITY_REVIEW.md](SECURITY_REVIEW.md)                                                                  |
| Fit with OpenFour (25%)        | Every buy goes through OpenFour's Core: the official one on a copy of mainnet in the tests, and on testnet a developer-owned set of OpenFour's own code, since the official testnet set had no token to trade; whole rounds tried with a live token of each preset, 9 of 15 working, tax tokens and other quote assets among them; an OpenFour trade module of our own, registered and used in a launch | [Where OpenFour comes in](#where-openfour-comes-in), [the presets](#which-openfour-launches-it-works-with), [the module](#a-launch-that-opens-with-a-round-the-sealedopening-module), `contracts/test/Fork.t.sol`, `contracts/test/SealedFork.t.sol` |
| What is new (20%)              | Paying into a launch separated from holding its token; proofs that bind relayer, fee and a gift of fee coin; a launch whose first buy is a pooled round; a count of who really buys first on Four.meme, over 72 hours                                                                                                                                                                                   | [Prior work, and what is new here](#prior-work-and-what-is-new-here), [Measured on BNB Chain](#measured-on-bnb-chain)                                                                                                                                |
| Execution (15%)                | Deployed on BNB Chain testnet with verified source; 114 contract tests, random call sequences checked against planted faults, tests against the live OpenFour, an end-to-end run, a browser run; one command runs all of it                                                                                                                                                                             | [On BNB Chain testnet](#on-bnb-chain-testnet), [Tests](#tests), `npm run check`                                                                                                                                                                      |
| Ease of use (10%)              | A live site that needs no wallet: demo wallets, one button that runs a whole round on chain, a check button on every round                                                                                                                                                                                                                                                                              | [The live site](https://androlic1.github.io/Shoal/)                                                                                                                                                                                                  |

## The problem

Buying a memecoin on a bonding curve is public twice over.

Before the buy, a pending order tells everyone that a wallet is about to buy and how much. On a curve, whoever gets in front pays less and the buyer pays more. After the buy, the chain shows which wallet holds what, for good. A holder who is known for one wallet is known for every token in it: people copy the wallet, trade against it, or come asking.

### Measured on BNB Chain

We counted it on Four.meme's own launch contract over 72 hours (20 to 23 December 2026, 8,822 launches and 28,690 buys; `scripts/measure.ts`, summary in [`docs/measure-72h.json`](docs/measure-72h.json)).

- **The creator is first, and in the open.** In 66.5% of launches the creator buys in the very transaction that creates the token.
- **Most launches draw nobody else.** Only 709 of the 8,822 (8%) had a buyer other than the creator in their first hour. Where there was one, 17% of the time it came in the creation block itself, 41% within ten blocks (about 4.5 seconds) and 76% within a minute; the median wait was about 9 seconds.
- **The early buyers are the same wallets again and again.** 417 addresses made all 1,280 buys that landed within ten blocks of a launch. 59 of them were early in five or more launches, and between them they were in 70% of the launches that had an early buyer; three addresses alone were in 40%. Nine of the ten busiest are plain wallets, not contracts.
- **The record names the buyer.** In a sample of 300 early buys, the address credited with the tokens was the wallet that sent the transaction in 84%.

So the first seconds of a wanted launch belong to a small set of wallets that anyone can list from the chain, and every buyer who follows is listed the same way. That is the record Shoal takes the holder out of.

What this does not show: it is one 72-hour window on one contract; buyers are counted by address, so one person with several wallets counts several times and "other than the creator" may still be the creator's second wallet; most launches get no follow-on buying at all; and a first 24-hour count looked faster (a median of 2.3 seconds) than the three days did, so the speed varies from day to day. Launches through other contracts are not in it.

The people this is for: someone who wants to buy into a launch without announcing a position; a group that wants to buy together without racing each other; a community that wants to let holders in without asking them which wallet is theirs.

## What Shoal does

A **round** is opened for one OpenFour token, with a fixed ticket size, a closing time and a price limit.

1. **Tickets.** Until the round closes, anyone takes tickets. Every ticket costs the same. With the payment goes a commitment, the public half of a key made in the buyer's browser.
2. **One buy.** After the close, anyone can press the button. The contract sends the whole pot to OpenFour's `buyByBudget` once. Every ticket gets the same number of tokens. There is no first buyer and no last one inside the round. If OpenFour cannot give at least the price limit per ticket, the buy is not made and every ticket is paid back in full.
3. **Claims.** A ticket's share is taken with a zero-knowledge proof of "I hold the key of one of this round's tickets, and it has not been used". The contract pays the address the proof names. A relayer can send the transaction, so the wallet that paid never appears next to the address that receives.

Around that core:

- **Coin for fees, without a link.** A new address that holds tokens but no BNB cannot move them, and sending it BNB from your own wallet would undo the privacy. A claim can carry a small gift of BNB that the relayer adds and is paid for in tokens. The proof signs the gift, so the relayer cannot keep it.
- **Backer pass.** A holder can prove "I backed round N" to a chat, a vote or a mint list without showing a wallet. The pass is bound to one holder address and one use, and tells nothing about which ticket it came from, or about the claim.
- **Selective disclosure.** Privacy that cannot be lifted when it has to be is a problem of its own. A holder can open exactly one ticket to an accountant, an auditor or an exchange. The reader checks it against the contract and sees which wallet paid for that ticket and where its payout went. Nothing else opens, not even the same wallet's other tickets, and nobody but the holder can make one.
- **Try to break it yourself.** Every finished round has a second button, _Try to join the two lists_. It plays the observer against that round with public data only: who sent each claim, whether a payout went to a paying wallet, whether a receiving address later moved the token to or from one, how many tickets each address took. It names every address the chain itself ties to a wallet, and for the rest says how often the best guess is right. The same from a script: `npm run observer`. Careless claims are caught; a holder sees it before anyone else does.
- **Check it yourself.** Every round page has a button that reads all tickets from the contract, rebuilds the round's tree in the browser, and sets what the contract owes over all rounds against what it holds.
- **Ticket keys you cannot lose by accident.** By default the key comes from one wallet signature, so the same wallet finds its tickets again on any device. Someone who wants a key that does not depend on the wallet can use a random key file instead.
- **Tokens priced in something else.** OpenFour prices some tokens in another asset than BNB, as Stock Meme tokens are. A round for such a token takes its tickets in that asset, buys with it, and pays back in it. The site shows every amount in the round's own asset.
- **A limit per wallet.** A round can cap the tickets one wallet may take, so that a launch is not mostly one buyer. It raises the cost of taking a round; it does not prove one person.
- **The smallest crowd.** A round can set the fewest different wallets that must take tickets. The contract counts them, and below that number it does not buy and pays every ticket back. A buyer knows before paying how small the crowd they hide in can be, and the contract keeps to it. Such a round also caps the tickets per wallet, tightly enough that fewer wallets cannot take every ticket and fail the round for free.
- **A runner for the buy.** Anyone may make a round's buy, which also means a contract could buy, make the round's buy and sell in one transaction. A round can name a runner: for the first five minutes after the sale closes only that address may make the buy, and anyone after that. A relayer that is the runner hands its transaction only to a private endpoint, so that it is first seen inside its block (`runner` in `createRound`, `executePrivately` in the library, `RUN_BUYS`, `PRIVATE_RPC_URL` and `RUN_KEY` for the relayer). This closes the one-transaction wrap and the view from the mempool; it does not stop a trader who holds a position across the close, which the price limit bounds.
- **A claim that is not sent when you ask.** The time of a claim says when its holder was at the keyboard, and a claim a minute after the buy stands out. A holder can hand the finished request to a relayer and name a span, from two minutes to a day; the relayer checks the request at once and sends it at a moment it picks at random inside that span, each ticket at its own. The holder can close the page. If the relayer does not send it, nothing is lost: the ticket is unspent and can be claimed any other way.
- **Sealed launches.** A token can be launched so that nobody can buy it on OpenFour before its opening round has. See [the SealedOpening module](#a-launch-that-opens-with-a-round-the-sealedopening-module).
- **Live demo.** One button runs a whole round with three demo wallets on a test network and ends with two lists side by side: the wallets that paid, and the addresses that hold the tokens.

## Privacy model

### What stays private, and from whom

| Fact                                              | Anyone watching the chain | The relayer | The round's opener |
| ------------------------------------------------- | ------------------------- | ----------- | ------------------ |
| That a wallet paid for tickets, and how many      | sees                      | sees        | sees               |
| The buy, its price, the share per ticket          | sees                      | sees        | sees               |
| That an address received a share                  | sees                      | sees        | sees               |
| Which ticket a claim used                         | cannot                    | cannot      | cannot             |
| Which paying wallet is behind a receiving address | cannot                    | cannot      | cannot             |
| The internet address a claim was sent from        | cannot                    | sees        | cannot             |

The full threat model, attacker by attacker, is in [THREAT_MODEL.md](THREAT_MODEL.md); what Shoal does not do is in [LIMITS.md](LIMITS.md); what four adversarial reviews found and what was done is in [SECURITY_REVIEW.md](SECURITY_REVIEW.md).

### Hiding the amount, or hiding the holder

There are two things a launch can hide, and they are not the same thing.

|                                                   | Order size before the buy                           | Who holds the token afterwards                                    |
| ------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------- |
| A plain buy on the curve                          | public                                              | public: the buying wallet holds it                                |
| Encrypted orders (sealed bids, encrypted amounts) | hidden until the round settles                      | public: each buyer's wallet receives its fill, on record for good |
| Shoal                                             | public as ticket counts; every ticket the same size | hidden: nothing joins a paying wallet to a holding address        |

Encrypting the order protects the moment of the buy. It leaves the buyer's wallet as the holder, so the wallet can still be watched, copied and targeted for as long as it holds. Shoal protects the holding: what a wallet paid stays public, and what it holds leaves the record. A Shoal ticket count does show how much a wallet put in; equal tickets and one price for all are what keep that from being an edge for anyone inside the round. The two approaches could be combined, and nothing in Shoal stands in the way.

The opener of a round is only the wallet that set its terms. It holds no key, gets no fee and cannot touch the money. The same goes for whoever presses the buy button. There is no operator, and the contract has no owner.

### How others verify that the rules were kept

- The contract is the only actor. It has no owner, no upgrade path and no pause. A round's terms are fixed when it opens.
- Every ticket is readable from the contract (`ticketsOf`). Anyone can rebuild the tree and compare it with the root the proofs are checked against. The site does this in the browser; `sdk/src/audit.ts` does it from a script.
- One ticket, one payout. Every spend proof carries a nullifier that is the same for the same ticket in the same round and says nothing about the ticket. The contract refuses one it has seen.
- A proof is bound to what it pays. It signs the action, the recipient, the relayer, the fee and the gift, for one round of one contract on one chain. A relayer or anyone else who changes any of them gets a proof that no longer verifies.
- The buy either meets the price limit for every ticket or does not happen.
- The proofs are Semaphore v4: the circuit, the trusted setup and the on-chain verifier are the audited ones, unchanged. Shoal adds no cryptography of its own.

### Threat model

| Who                                | What they can try                                                      | What happens                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A chain observer                   | Link a receiving address to a paying wallet                            | Sees both sets; the proof gives nothing to join them. What is left is timing, amounts and later behaviour, listed below.                                                                                                                                                                                                                      |
| A relayer                          | Redirect a payout, raise its fee, keep the gift                        | All three are signed by the proof; the contract rejects the change.                                                                                                                                                                                                                                                                           |
| A relayer                          | Censor a claim                                                         | Can refuse. The holder uses another relayer or sends the claim directly; the money cannot be taken or frozen.                                                                                                                                                                                                                                 |
| A relayer                          | Log who connects                                                       | Sees the internet address and the receiving address, not the ticket. Use a VPN or Tor if that matters.                                                                                                                                                                                                                                        |
| Someone who saw a claim            | Replay it, or use the same ticket in another round or on another chain | The nullifier is used; the scope names chain, contract and round.                                                                                                                                                                                                                                                                             |
| A front-runner                     | Push the price up before the round's buy and sell into it              | The price limit bounds the loss: past it, the buy is not made and tickets are paid back. Within it, a public buy can be sandwiched, and a buy anyone may make can be wrapped in one transaction. A round with a runner that sends privately closes both; what is left is buying before the close and selling after, at the trader's own risk. |
| The round's opener                 | Set bad terms                                                          | Terms are public before anyone pays. The site shows the price limit against OpenFour's live quote.                                                                                                                                                                                                                                            |
| A token with a transfer hook       | Re-enter the contract during a payout                                  | State is written before any transfer, and the contract is guarded against re-entry.                                                                                                                                                                                                                                                           |
| A token that taxes transfers       | Leave the contract short                                               | The share per ticket is what the contract actually received, measured by its balance.                                                                                                                                                                                                                                                         |
| Whoever presses the buy button     | Choose the moment                                                      | Anyone can press it, in a window that the round fixes. The price limit holds whoever presses.                                                                                                                                                                                                                                                 |
| Someone asking for proof of origin | Demand the holder's whole history                                      | The holder opens one ticket with a disclosure. Each ticket has its own secret, so the rest stays closed.                                                                                                                                                                                                                                      |
| A future quantum computer          | Open today's records                                                   | See below.                                                                                                                                                                                                                                                                                                                                    |

### What can still give a holder away

- **A small round.** A claim hides among the round's tickets. If one wallet bought nine of ten, nine of ten claims are that wallet's. The site shows the size of the set on every round.
- **The node the page reads through.** A network node sees every question a page asks it. The site therefore never asks about one of your tickets: it reads the round's whole public history and works out in the browser which tickets are yours and which are paid out. See [where data goes](THREAT_MODEL.md#where-data-goes).
- **Timing.** The first claim after a buy stands out, and a claim sent by hand shows when its holder was there. Claims have no deadline, and a relayer can hold a claim and send it at a random moment; the relayer itself still knows when the request reached it.
- **What happens next.** If the new address sends its tokens to the paying wallet, or is funded from it, the link is back. Several tickets claimed to one address are seen to belong together.
- **Sending the claim yourself.** Without a relayer the sender is public. The site warns before this.
- **Ticket counts.** How many tickets a wallet bought is public. Only which claims are its own is not.

### If a quantum computer arrives

Which ticket a claim used is hidden by the zero-knowledge property of the proof and by a hash, not by a problem such a machine solves. A recording of today's chain does not give it up later, provided the ticket key itself stays secret. A ticket key derived from a wallet signature is as secret as that wallet's key, which a quantum computer could recover; a random ticket key file does not depend on the wallet at all, and the site offers both.

Forging a proof is another matter. Groth16 rests on elliptic-curve pairings, as do the chain's own signatures. A forger could drain a round's unclaimed money. That risk exists only while money sits unclaimed, and it is the same class of risk the chain itself carries. Shoal does not claim to be post-quantum secure; it claims that the privacy of past claims does not expire.

## What it is worth to Four.meme and BNB Chain

- **It answers what the chain shows today.** In 72 hours of launches, the outside buyers who arrive in the first seconds are the same few wallets: 59 addresses were early in 70% of the launches that had an early buyer. A creator who opens with a sealed round takes that race away for their launch, and the first holders are the people who backed it, each at the same price.
- **It brings buyers who now stay out.** A wallet that is watched, copied or simply known cannot buy early without telling everyone. With a round it can back a launch and hold the token at an address nobody connects to it.
- **Nothing in OpenFour changes.** A round buys through OpenFour's Core like any buyer, so every fee and tax a preset sets is paid as usual; a whole round ran with a live token of each of the nine presets trading on mainnet, tax tokens and other quote assets included. The token stays the token: no wrapper, no second market.
- **One module for creators.** SealedOpening is an ordinary OpenFour trade module. A preset that uses it gets a launch whose first buy is the pooled round, and behaves like any other token afterwards.
- **Privacy that can be opened.** A holder can open exactly one ticket to an auditor or an exchange, and a round's books can be checked by anyone. That is the kind of privacy a public launch platform can stand behind.

## Where OpenFour comes in

Shoal is built on OpenFour as it is deployed, through its public interfaces:

- It reads the **Registry** for the Core (`openFourCore()`).
- `createRound` asks the **Core** (`tokens(token)`) whether the token is OpenFour's own, not paused, and whether its vault is still in the trading phase, and what it is priced in. Anything else is refused.
- `execute` makes the round's buy with the Core's `buyByBudget`, with the price limit as `minAmountOut`, and keeps for the tickets whatever the Core leaves unspent. For a token priced in another asset it allows the Core exactly the pot for that one call and withdraws the allowance in the same transaction.
- The site and the relayer price buys and gifts with OpenFour's **Tools** (`estimateBuyByBudget`, `estimateSell`).

The tokens are the token's own; nothing is wrapped. They leave the contract only to addresses that proofs name.

### Which OpenFour launches it works with

A round is not written for one kind of token. `npm run presets` takes every preset on the official OpenFour Registry, finds a live token of that preset among the Core's recent trades, and runs a whole round with it on a copy of BNB Chain: two wallets take tickets, the round buys once through the official Core, one ticket is claimed to a new address with a real proof, what arrived is compared with what the contract says a ticket got, and the round is audited. The result at block 141088419 ([`docs/presets.json`](docs/presets.json)):

| OpenFour preset               | Live token tried                                                                 | Tickets paid in | A whole Shoal round                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------- |
| Bonding V1                    | [羊帆起航](https://bscscan.com/token/0x092e3713560e1f659dce5ef558e547b162fc4444) | RYDE4           | Works: bought, a claim paid a new address in full, audit passed                                   |
| Likwid Dex                    | [air](https://bscscan.com/token/0x43a0efa9f59f2120501f124f916060c12a405748)      | BNB             | Works: bought, a claim paid a new address in full, audit passed                                   |
| Royalty                       | [JEPA](https://bscscan.com/token/0x538a5cadfada52e4d87069456b542c74725bffff)     | BNB             | Works: bought, a claim paid a new address in full, audit passed                                   |
| Goplus Creator Incentives     | [HALO](https://bscscan.com/token/0xbaa810e59a711160cdfe55656efd007cbccadf6b)     | BNB             | Works: bought, a claim paid a new address in full, audit passed                                   |
| Cubepeg                       | [CZ APES](https://bscscan.com/token/0x8e0e2e2c317d64f1bfa0611f8d22fea037314d45)  | BNB             | Works: bought, a claim paid a new address in full, audit passed                                   |
| Divflex Basket                | —                                                                                | —               | Not tried: no token of this preset traded in the window.                                          |
| Bonding Lista V2 Stake Tax V1 | [UU](https://bscscan.com/token/0x7d7b00db063a0ff8ee7978e20bdc2cabcc4cffff)       | U               | Works: bought, a claim paid a new address in full, audit passed                                   |
| Bonding Tax4Stock SIH V1      | [Bringer](https://bscscan.com/token/0x113d7364159e5e533127892dc4afe1dd91abffff)  | BNC4            | Works: bought, a claim paid a new address in full, audit passed                                   |
| Tapeout Meme V1               | —                                                                                | —               | Not tried: no token of this preset traded in the window.                                          |
| Binance Agent ID Exclusive    | —                                                                                | —               | Not tried: no token of this preset traded in the window.                                          |
| Pika                          | [4OS](https://bscscan.com/token/0x2dab241644b4c645b3cc3d72fecf7df2cf116666)      | USDT            | Works: bought, a claim paid a new address in full, audit passed                                   |
| Tax Credit                    | [LARVA](https://bscscan.com/token/0xfc1e49a93d39d7b92804918aab9ee21b3eddffff)    | USDT            | Works: bought, a claim paid a new address in full, audit passed                                   |
| BAKE4 Presale                 | —                                                                                | —               | Not tried: no token of this preset traded in the window.                                          |
| (no name)                     | —                                                                                | —               | Not tried: no token of this preset traded in the window.                                          |
| Debox                         | —                                                                                | —               | Not tried: OpenFour gives no quote for a buy of its one live token, to a wallet or to a contract. |

9 of the 15 presets work, 0 fail, and 6 could not be tried: five because no token of theirs was trading on the curve in the three days looked at, and one, Debox, because OpenFour gives no quote for a buy of its one live token. The ones that work include tax tokens (Stock4, Tax Credit, the Lista stake-tax preset) and tokens priced in other assets than BNB: the tax is taken by OpenFour on the trade, so every ticket gets the same amount after it, and a claim then moves the tokens wallet to wallet in full. A preset that limits who may buy, or a token that takes a part of every transfer, would show in this table as not working; none of the nine did. Bonding V1, the plain preset, had one live token in the window, priced in RYDE4, an asset that has left its own curve; the test buys it on PancakeSwap on the local copy, and that row was run a day after the others. It is also the preset of REEF and KELP on the test network, where every round on the live site runs.

### A launch that opens with a round: the SealedOpening module

OpenFour presets are built from modules, and the trade module decides who may buy and when. `contracts/src/SealedOpening.sol` is such a module, written to OpenFour's trade-module interface. A token created with it cannot be bought by anyone until the round its opener runs on Shoal has made its one buy, at one price for every ticket. After that buy it trades like any other OpenFour token.

- Before the round buys, the Core refuses every other buyer: a wallet, a bot, the opener's own wallet, and a round on Shoal opened by anyone else.
- The module holds no state and has no key. While Shoal makes a buy it says which round is buying (`buying()`); the module asks Shoal who opened that round and for which token.
- If the round never buys, the token opens by itself when the sealed time runs out (at most 14 days), so a launch cannot stay shut.
- While sealed, sells are refused too. Nothing has been sold yet, so a sell could only come from tokens that reached a wallet some other way, ahead of the round.
- The module works with one Shoal contract, fixed in its code and the same for every token that uses it. A creator cannot point a launch at a look-alike contract that lets a chosen wallet in first, and anyone can tell a sealed launch by its module alone.
- If Shoal cannot be read, the trade fails: an unreadable answer never opens a launch. The seal still ends by time, because Shoal is not asked once it has.

This removes the first-block race from a launch: there is no first buyer to be, and who holds what afterwards is not readable from who paid.

What a reviewer at OpenFour would check before registering it, claim by claim with the test for each, is in [`docs/OPENFOUR_REVIEW.md`](docs/OPENFOUR_REVIEW.md).

On BNB Chain testnet the module is registered on a developer-owned OpenFour Registry as `module.trade.shoal_sealed_opening_v2`, with a preset that is OpenFour's bonding preset with this one slot changed, and the token TIDE was launched with it. `npm run launch` repeats the whole thing against the real Core and checks each claim above; see [On BNB Chain testnet](#on-bnb-chain-testnet). Against the official Registry and Core the same is tested on a copy of BNB Chain (`contracts/test/SealedFork.t.sol`). On BNB Chain itself modules are registered by OpenFour after its review, which is the next milestone.

## Architecture

```
contracts/src/Shoal.sol        the round contract: tickets, the buy, claims, refunds, passes
contracts/src/SealedOpening.sol  an OpenFour trade module: the launch stays shut until a round has bought
contracts/src/interfaces/      the parts of OpenFour's interfaces that Shoal calls
contracts/src/demo/            a test dollar for test networks, not part of Shoal
sdk/src/                       TypeScript library: ticket keys, proofs, reads, writes, relaying, audit
relayer/server.ts              the relayer as an HTTP service
relayer/worker.ts              the same relayer as a Cloudflare Worker; held requests are kept and sent by its alarm
web/                           the site (React, Vite); talks to the chain directly, no backend
scripts/                       local setup, end-to-end runs, the check script
```

- **Contract.** About 11 KB of bytecode. Rounds keep their tickets in an incremental Merkle tree (zk-kit LeanIMT, Poseidon). Proofs are checked by Semaphore's verifier. No owner, no upgrade, no pause, no fee to anyone but an optional relayer the claimer chose.
- **Limits fixed in the contract.** 2 to 4,095 tickets a round; up to 32 tickets a call; ticket sale up to 30 days; buy window 10 minutes to 7 days; relayer fee at most 10% of a payout.
- **Keys.** One 32-byte secret per wallet, from a signature over a message that names the chain and the contract, or random. Each ticket's key is derived from it by round and number, so nothing has to be stored per ticket.
- **Proofs** are made in the browser in about a second. The proving files are served with the site.
- **Relayer.** Checks a request, simulates it, sends it, one at a time. It prices a gift by what OpenFour would pay for the tokens it takes. It holds no user funds. It runs as a Node service (`relayer/server.ts`) or as a Cloudflare Worker (`relayer/worker.ts`); the live site uses the Worker, which keeps a held request in storage and sends it by itself at the chosen moment, with no tab or process left open.

## On BNB Chain testnet

| What                                         | Address                                                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Shoal                                        | [`0x3df0037379314d2722f25da77d269f43872d44f2`](https://testnet.bscscan.com/address/0x3df0037379314d2722f25da77d269f43872d44f2) |
| Semaphore verifier                           | [`0x33a51628cb2f991aca6d14472ca11f9c644257d6`](https://testnet.bscscan.com/address/0x33a51628cb2f991aca6d14472ca11f9c644257d6) |
| OpenFour Registry                            | [`0x6Fb1D17a9495B3A2D509012B0B0C2AF162f47335`](https://testnet.bscscan.com/address/0x6Fb1D17a9495B3A2D509012B0B0C2AF162f47335) |
| OpenFour Core                                | [`0x758CE1505aF88ed451Bd9FFc3969bcc9AF2B42ff`](https://testnet.bscscan.com/address/0x758CE1505aF88ed451Bd9FFc3969bcc9AF2B42ff) |
| REEF, a test token on OpenFour               | [`0x1e6B1692e57516e7CA97333D38677Db52283fA36`](https://testnet.bscscan.com/address/0x1e6B1692e57516e7CA97333D38677Db52283fA36) |
| SealedOpening module (implementation)        | [`0x99f9a14dd104cb7c3ca42af867f31d787a49b54c`](https://testnet.bscscan.com/address/0x99f9a14dd104cb7c3ca42af867f31d787a49b54c) |
| TIDE, launched with the module               | [`0xAe9b0D43C1d557ef76aD0596B4E07fD837D8610f`](https://testnet.bscscan.com/address/0xAe9b0D43C1d557ef76aD0596B4E07fD837D8610f) |
| TIDE's own copy of the module                | [`0xcc07C9f7879F90Fb1Edb0e6C6436dB49164d0591`](https://testnet.bscscan.com/address/0xcc07C9f7879F90Fb1Edb0e6C6436dB49164d0591) |
| Test dollar, a stand-in that anyone can mint | [`0x8ac09333d3c0480e7a9dd2a98613041eabcac874`](https://testnet.bscscan.com/address/0x8ac09333d3c0480e7a9dd2a98613041eabcac874) |
| KELP, a token priced in the test dollar      | [`0x78a68A0f4fD8662Df1DB2ab580e0A87c6712f436`](https://testnet.bscscan.com/address/0x78a68A0f4fD8662Df1DB2ab580e0A87c6712f436) |

The source of the four contracts deployed for this project is verified on Sourcify: [Shoal](https://repo.sourcify.dev/97/0x3df0037379314d2722f25da77d269f43872d44f2), the [Semaphore verifier](https://repo.sourcify.dev/97/0x33a51628cb2f991aca6d14472ca11f9c644257d6), the [SealedOpening module](https://repo.sourcify.dev/97/0x99f9a14dd104cb7c3ca42af867f31d787a49b54c) and the [test dollar](https://repo.sourcify.dev/97/0x8ac09333d3c0480e7a9dd2a98613041eabcac874). TIDE's own copy of the module is a minimal proxy that the Core made from the implementation.

The OpenFour contracts here are OpenFour's own code, on a **developer-owned** set, not on OpenFour's official Registry. OpenFour's public testnet set had no token to trade, so this set was made with the fork-deploy kit from OpenFour's developer repository, which creates a developer-owned copy from the implementations already on chain. REEF was created on it with the kit's test-token script. On such a set the developer registers modules; on BNB Chain itself OpenFour does, after its review. What Shoal and the module do against the **official** Registry and Core is shown by the fork tests, on a copy of BNB Chain.

The rounds there:

| Round | What it shows                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | REEF, bought. Tickets can be claimed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 2     | REEF, failed. Tickets are paid back.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 3     | REEF, open for visitors.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 4     | TIDE, opened by a stranger. OpenFour refused its buy: the launch was sealed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 5     | TIDE, opened by the launcher. [Its buy](https://testnet.bscscan.com/tx/0x5de8d389d70ccab5ceb9fb77adb02706fbe759fa16dc55aee089a72b9b64989c) was the token's first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 6     | KELP, paid in test dollars, at most 3 tickets a wallet. [Its buy](https://testnet.bscscan.com/tx/0xc12bcc48efb2e7f816cb15b1d96240fa06f3bf71510f6ab61588eb365034a896) spent dollars, and the claim paid tokens and the unspent dollars to a new address.                                                                                                                                                                                                                                                                                                                                                                                                             |
| 7     | REEF, with a runner, at most 2 tickets a wallet and at least 3 wallets. A stranger's attempt to make the buy in the runner's five minutes was refused; [the runner's buy](https://testnet.bscscan.com/tx/0x08887cfea21a143985cb3b27f57276dcdb9ad01265eb05ad5320e2b8064dfa9b) went through.                                                                                                                                                                                                                                                                                                                                                                          |
| 8     | KELP, open for visitors, paid in test dollars, at most 5 tickets a wallet. The site gives test dollars on a button.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 15    | REEF, a crowd: 24 new wallets took 48 tickets, one to three each; it would not have bought with fewer than 20 wallets. [Its buy](https://testnet.bscscan.com/tx/0xe1ea9b79597da24719efa169ed36f41450ba1710c7d48ceaf364d90903e29a1e) went through OpenFour. An hour later 12 tickets were claimed to new addresses through a relayer, and the observer tied none of them to a paying wallet ([what it found](docs/observer-round15.json)). The relayer in this run was the key that opened the round, and the 12 claims were sent within a minute of each other; a holder who wants distance in time as well uses a held claim. The costs below were measured on it. |
| 16    | REEF, a crowd with nothing shared: 24 new wallets took 48 tickets, at most three each; the price limit was nine tenths of OpenFour's quote; the runner, a key of its own that neither opened the round nor bought a ticket, made [the buy](https://testnet.bscscan.com/tx/0xae2588a9a4b5e8f56071006b367ffdf253f473f5f5ed9f69a4c1b82f96cde8d5). Twelve claims were handed to the relayer service to hold, and it sent them one by one between 8 and 95 minutes after the close. The observer tied none to a paying wallet and found no claim in a burst and no relayer that took part ([what it found](docs/observer-round16.json)).                                 |

Rounds 9 to 14 are on the chain too and are left out of the table: four runs of the live demo with three wallets each, a one-wallet try, and a first attempt at the crowd that stopped at two wallets, did not buy, and pays its tickets back.

The module is registered as `module.trade.shoal_sealed_opening_v2`, in preset number 475484303159. The demo wallets and the demo relayer on this network use published test keys that hold only free test coin; `scripts/deploy.ts` refuses to make such keys on a network with real coin. The whole deployment can be repeated with `scripts/deploy.ts`, `npm run launch`, `npm run dollar-round` and `npm run runner-round`; their headers list the settings. OpenFour's Registry does not let a registered module be replaced, so a new version of the module takes a new name; `_v2` is the one bound to this Shoal.

### What a round costs

Measured on round 15, a real round of 24 wallets and 48 tickets on the test network. Gas is what the transactions used there, the median where there were several, with the least and the most beside it; the price is BNB Chain mainnet's gas price (0.05 gwei) and Chainlink's BNB/USD ($453.36), both read when the table was made.

| Step                               | Who pays                         | Gas                                        | On mainnet |
| ---------------------------------- | -------------------------------- | ------------------------------------------ | ---------- |
| Open a round                       | whoever starts it                | 340,622                                    | $0.0077    |
| Take 1 ticket                      | each wallet                      | 235,396 (median of 8; 222,459 to 264,481)  | $0.0053    |
| Take 2 tickets                     | each wallet                      | 360,596 (median of 8; 315,091 to 386,058)  | $0.0082    |
| Take 3 tickets                     | each wallet                      | 472,837 (median of 8; 430,293 to 539,620)  | $0.0107    |
| Buy on OpenFour for all 48 tickets | anyone, once                     | 1,003,496                                  | $0.0227    |
| Claim one ticket to a new address  | a relayer, repaid from the claim | 397,957 (median of 12; 397,933 to 415,069) | $0.0090    |

A wallet that takes one ticket and claims it pays about a cent and a half in all, and the claim's part of that comes out of the claim itself, so the receiving address needs no coin. One proof in a tree of 49 leaves (the round's 48 tickets and one made for the measurement) took 0.6 seconds in Node on the machine that made the table; a browser takes a few seconds. `npm run costs` measures it again from the chain and writes [`docs/costs.json`](docs/costs.json).

## Run it

Needs Node 22 and [Foundry](https://book.getfoundry.sh/).

```bash
npm install
forge install foundry-rs/forge-std --no-git

# a local copy of BNB Chain with the live OpenFour on it
anvil --fork-url https://bsc-rpc.publicnode.com --port 8547 --block-time 1 &

# the contract, demo wallets and four sample rounds; TOKEN is any token trading on OpenFour
TOKEN=0xbaa810e59a711160cdfe55656efd007cbccadf6b npm run local

# the site
cd web && VITE_NETWORK=local npx vite
```

Open the address Vite prints. "Connect" offers three demo wallets, so no wallet extension is needed. "Live demo" runs a whole round on one button.

Nothing is sent to the real network: `anvil` keeps a private copy.

## Tests

```bash
BSC_RPC_URL=https://bsc-rpc.publicnode.com TOKEN=0xbaa810e59a711160cdfe55656efd007cbccadf6b npm run check
```

runs everything:

| What                                    | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Contract, 114 tests                     | Foundry. Every rule and every refusal, fuzz tests for solvency, ten tests with real Semaphore proofs against the real verifier, rounds paid in another asset, the per-wallet limit, the wallet floor, the runner's time, nineteen for the SealedOpening module, and random call sequences with the rules checked after every call (see [SECURITY_REVIEW.md](SECURITY_REVIEW.md)).                                                                                                                                                                                                                                                          |
| Contract against live OpenFour, 8 tests | Foundry on a copy of BNB Chain. A round buys a real OpenFour token through the real Core and pays it out through proofs; an unmeetable limit pays back; an unknown token is refused. The SealedOpening module is registered on the official Registry and a token launched with it on the official Core: nobody buys before the opening round. The official Core launches a token priced in USDT and a round buys it with USDT.                                                                                                                                                                                                             |
| Library, 20 tests                       | Vitest. Keys, what proofs sign, real proofs, passes, disclosures, fees.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| End to end                              | A script plays three buyers, the buy, relayed claims with and without a gift, what a relayer must refuse, a disclosure, a pass, a round with too few tickets and one with too few wallets, and the audit, against live OpenFour on a copy.                                                                                                                                                                                                                                                                                                                                                                                                 |
| Relayer service                         | Over HTTP: quotes, sends, refusals, size and rate limits, two identical requests at once, and a round's buy made by the relayer it named as runner, through a stand-in private endpoint, with a stranger's attempt refused.                                                                                                                                                                                                                                                                                                                                                                                                                |
| The hosted relayer                      | `scripts/hosted-relayer-test.ts` against the Worker on Cloudflare, over the network, with real claims on the test network: what it refuses, a claim sent at once, the same claim again, a claim it holds and sends by itself, and the buy of a round that named it as runner. Not part of `npm run check`: it spends tickets of a testnet round.                                                                                                                                                                                                                                                                                           |
| The observer against a crowd            | `npm run test:observer`, on a copy of BNB Chain with the live OpenFour: 30 wallets take 60 tickets, the round buys, and 18 tickets are claimed. Three are claimed carelessly (sent by the paying wallet, paid to the paying wallet, tokens sent on to the paying wallet) and the observer must tie each of those to its wallet; twelve are claimed with care and it must tie none. For a careful claim its best guess is right 5.3% of the time, against 3.3% for a blind guess among 30 wallets; three tickets claimed to one address narrow that address to 9 wallets. Result in [`docs/observer-crowd.json`](docs/observer-crowd.json). |
| A crowd on the test network             | `scripts/crowd-round.ts` against the deployed contract: 24 new wallets take one to three tickets each and the round buys; run again with `CLAIM`, it starts the relayer service with a key of its own, half of the wallets hand it their claims to hold and send over the time given, and the observer is set on the round. This made round 16; round 15 was made by an earlier version, in which the opener's key relayed.                                                                                                                                                                                                                |
| Held claims                             | In the relayer test and in the browser: a claim handed over is checked, held, sent at a later moment inside the span named, and pays the address; one that could not succeed is not held.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Planted faults                          | `scripts/faults.sh`: fourteen faults put into a copy of the contract, one at a time; the tests fail on every one. About 25 minutes, so not part of `npm run check`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| OpenFour presets                        | `npm run presets`: a whole round with a live token of every preset on the official Registry, on a copy of BNB Chain. Not part of `npm run check`, because it depends on which tokens are trading that day.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Site                                    | Playwright drives every flow in a real browser: tickets, the buy, claims through the relayer and directly, refunds, pass, disclosure, audit, opening a round, the live demo, bad input.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| On the test network                     | `npm run launch` and `npm run dollar-round` repeat a sealed launch and a round paid in a test dollar against the real Core there, and check every step.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Without `BSC_RPC_URL` and `TOKEN` the first three run and the rest are skipped.

## What is simulated

- The local setup and the tests run on a private copy of BNB Chain. OpenFour there is the real, deployed OpenFour; the token is a real OpenFour token; only the coin is not real.
- On a test network the site carries demo wallets whose keys are published in the page, so that anyone can watch without a wallet. Its relayer there is a hosted one, the Worker in `relayer/worker.ts` at `https://shoal-relayer.shoal.workers.dev`, whose key is not in the page; a build with no relayer address falls back to a relayer inside the page with a published key. On a network with real coin there are no demo wallets and no relayer in the page.
- Contract unit tests use mock OpenFour contracts (`contracts/test/mocks`) to reach cases the live one does not offer on demand, such as a taxed token or a re-entering one.

## How a relayer protects itself

A relayer pays gas for strangers, so it checks every request before it sends anything. The fee must be worth its own part, the gas and any gift with a margin, priced by what OpenFour would pay for the tokens now. A round whose tickets are too small to pay for the gas is not served; its holders claim from a wallet. Gas is fixed before sending and capped, so a recipient that runs code when it is paid cannot make the relayer pay for more than the cap; a recipient that needs more is refused. These rules are in `sdk/src/relay.ts` and are tested end to end, with a recipient built to burn gas. A relayer started with `MAX_DELAY` also holds claims for later: it checks a request in full before it agrees to hold it and again when it sends, holds at most 500 at a time, and tells only the holder of a random handle what became of a request.

## Known limitations

The full list is in [LIMITS.md](LIMITS.md). The ones that matter most:

- **Not audited.** The proof system is; the round contract has tests and reviews, and no audit.
- **Tokens that cannot be transferred wallet to wallet** before they graduate cannot be paid out. Do not open a round for a token whose preset locks transfers.
- **The round's buy can be traded around, within the price limit.** A round whose runner is a relayer with a private endpoint cannot be wrapped or seen coming; a round without a runner can be. Either way someone can buy before the close and sell after the buy at their own risk. The opening round of a sealed launch has nobody in front of it.
- **A claim hides among its round's tickets and no better.** Small or lopsided rounds hide little. A round can require a least number of wallets, with a cap on each wallet's tickets; both count wallets, not people.
- **Rounds paid in another asset** are served by the relayer only if it does not charge for gas, and it adds no gift of BNB to their claims. An asset that takes a cut on transfer, or whose issuer freezes holders, does not fit.
- **The per-wallet limit** counts paying addresses, not people.

## Misuse risks

- **Hiding the source of funds.** A round that fails pays tickets back to any address, so a round opened with terms that cannot be met could be used to pass BNB, or the asset the round is paid in, through. What limits this: deposits are public and in fixed ticket sizes, rounds are short-lived, the hiding set is only that round's tickets, and relayers can and should refuse requests they are not allowed to serve. A deployment that needs more can run a screening relayer and a front end that lists only rounds it has checked; the contract leaves room for both without owning either.
- **Hiding insiders.** A team could buy its own launch through a round. It hides which address got what, not that the round bought, how much, or at what price, and every ticket paid the same.
- **A disclosure in the wrong hands.** It holds the opened ticket's secret. The payout is already made, so nothing can be taken, but the reader could make backer passes from that ticket, and the link it shows is shown for good. The site refuses to open a ticket that is not paid out yet.
- **Sybil passes.** A backer pass proves one ticket, not one person. A wallet with ten tickets can make ten passes.

## Prior work, and what is new here

- **Semaphore v4** (PSE): the circuit, the verifier contract, the identity and proof libraries. Used unchanged.
- **zk-kit LeanIMT and Poseidon** for the tree.
- **OpenFour**: its Registry, Core and Tools interfaces, from the public documentation repository.
- **viem, React, Vite, Foundry.**

Everything else in this repository was written for this hackathon: the round contract and its tests, the SealedOpening module, the library, the relayer, the site.

What we believe is new: using a membership proof to separate _paying into_ a launch from _holding_ its token, with one equal-price buy in between; proofs that bind relayer, fee and a fee-coin gift, so that a fresh address can be made usable without ever being funded by its owner; a pass that proves backing without a wallet; and a disclosure that lets the holder, and only the holder, open one ticket to one reader.

## Next milestone

1. Review and registration of the SealedOpening module by OpenFour, so that launches on BNB Chain can use it.
2. A public relayer on BNB Chain with a private endpoint, so that every round's buy stays out of the public mempool by default.
3. Relayers that price gas for rounds paid in another asset.
4. An external review of the round contract.

## Licence

MIT. See [LICENSE](LICENSE).
