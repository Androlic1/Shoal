# Shoal

A launch on OpenFour whose first buy is one pooled buy: wallets take equal tickets, the pot buys once at one price, and each ticket's share is then taken to any address with a zero-knowledge proof that says "one of this round's tickets" and never which. What a wallet paid stays public; which address holds the tokens afterwards is not on the record.

Sealed-bid and encrypted-order designs hide your bid and leave your wallet as the public holder. Shoal hides the holder.

Built for the Four.meme track, "Private Moves, Public Memes", of the BNB Privacy Hackathon.

[![checks](https://github.com/Androlic1/shoal/actions/workflows/check.yml/badge.svg)](https://github.com/Androlic1/shoal/actions/workflows/check.yml)

- Live site: https://androlic1.github.io/Shoal/ (BNB Chain testnet; no wallet needed)
- Demo video: _added at submission_
- Contract: [`0x031ea4f5fd069a66dc1439d3485a751e25b117f7`](https://testnet.bscscan.com/address/0x031ea4f5fd069a66dc1439d3485a751e25b117f7) on BNB Chain testnet; every address and transaction is in [docs/TESTNET.md](docs/TESTNET.md)

![The live demo after a run: the wallets that paid on one side, the addresses that hold the token on the other](docs/demo.jpg)

## The sealed launch

The main use is a token launch. A creator launches on OpenFour with Shoal's trade module, `SealedOpening`, and the launch then runs like this:

1. **Nobody buys before the round.** The creator names one round on Shoal as the opening round, once; the module records it and it cannot be changed. Until that round has made its one buy, OpenFour's Core refuses every other buy of the token: from a wallet, a bot, the creator, and any other round, the creator's own included. The module names only a round that must buy before the seal ends, so the round cannot be overtaken by the seal running out. Directly behind the round's buy the token is open: a buy in the same transaction or the next is an ordinary public buy, at the price the round left, and nothing limits it.
2. **Ten wallets or more, none above a tenth.** The module names a round as the opening round only if the round's own terms say so: it does not buy unless at least 10 different wallets took tickets, no wallet may take more than a tenth of it, and shares are released in two or more parts over at least an hour. A team cannot take the opening buy with one wallet or three. That is true of the opening buy only: the next buy is anyone's, of any size. What ten wallets do and do not prove is in [THREAT_MODEL.md](THREAT_MODEL.md#an-insider-launch).
3. **Tickets for any wallet, or for invited wallets only.** A round can name its wallets. The invited can also be listed privately: each sends the creator a code that names no wallet, and takes tickets from any wallet with a proof that it holds one of the listed codes.
4. **One price for all.** The whole pot goes into OpenFour in one buy, inside a price limit. Every ticket gets the same number of tokens. There is no first buyer.
5. **Claims come in parts, and can open later.** The round releases each share in two to eight equal parts over a set schedule, so nobody sells everything in the first hour, and can keep all shares back for a set time, so no claim follows the buy by minutes. Each part is claimed with a proof of its own and can go to an address of its own. A relayer holds each claim and sends it at a moment of its own choosing.
6. **Holders end at addresses nobody can tie to them.** A claim names any address. The proof does not say which ticket it spends, and the relayer adds a little coin for fees, paid for out of the claim, so that the new address can make its first transactions without coin from its owner. On tickets too small the gift is cut and does not pay for a transfer; [LIMITS.md](LIMITS.md#shares-paid-in-parts) gives the size from which it does.

**Round 21 on the test network is this, run in full** ([the round](https://androlic1.github.io/Shoal/#/round/21), [its transactions](docs/TESTNET.md#round-21-the-sealed-launch)). Nobody could buy the token directly, and OpenFour refused a stranger's round for it and the creator's own second round. The module refused to name a round that a few wallets could fill and a round that could still buy after the seal ended, and named round 21: it buys only with 16 wallets or more, a wallet may take 3 tickets where the round needs 30, shares come in three parts, and its buy had to be made by the time the seal ended. A wallet that was not invited was refused a ticket. 24 invited wallets, 8 of them invited privately, took all 48 tickets, one to three each. [The buy](https://testnet.bscscan.com/tx/0x08d5e0a92c12fb7f4071b5df5255d5f802653a20816a260224dc941013a4503b) was the token's first, inside a limit of nine tenths of the opening price for a full round. Claims opened 30 minutes later, in three parts 20 minutes apart; each wallet had handed the hosted relayer one claim for each part of one ticket, each to a new address of its own, to be sent at a random moment within 90 minutes of that part opening. Every third new address then moved half of its tokens on to another new address and paid the fee from the coin the relayer had added to its claim. No other coin was sent to any of them.

One thing went wrong. The relayer sent 61 of the 72 claims on its own. Twice the network node answered a gas price of nothing, the relayer sent a transaction priced at nothing, and every later transaction waited behind it; the relayer reported 11 claims of the third part as not sent. The two transactions were replaced by hand at about 19:25 UTC, some 45 minutes after the relayer's last claim of its own, and all 72 claims were then paid, the last 11 together and not at their random moments. The relayer now sends at a price that is never below 0.1 gwei and sends a transaction again at twice the price if it is not included within 45 seconds. That change was deployed after this round and has not been exercised by a failure on the test network. The account, with the transactions, is in [docs/TESTNET.md](docs/TESTNET.md#round-21-the-sealed-launch).

Round 21 was made with the module one version before the one in this repository, `module.trade.shoal_sealed_opening_v4`, which is the present module without rosters; both are registered on the test network with their source verified. An earlier launch, round 17 with the token REEF, was run with the module one version earlier (`..._v3`). That version would also name a round able to buy after the seal ended, and round 17 was such a round by 401 seconds; it bought 53 minutes before the seal ended. It stays on the chain as an earlier run, and the modules after it refuse a round of that shape.

**A list the opener does not write.** In round 21 the opener chose who was invited. A sealed token can instead be bound, when it is created and for good, to a **roster**: a public list of invitation codes kept by another address, which can add to it and take nothing off. The module then names as the opening round only a round that carries that list as it stands at the naming and no wallet by address, has a ticket for every member at the limit for one wallet, and sells for ten minutes or more from the naming. So the opener cannot add a friend, and cannot leave a member out by copying the list early, by selling too few tickets or by closing the sale at once; what the opener still picks is the moment. **[Round 35](https://androlic1.github.io/Shoal/#/round/35) on the test network is such a launch** ([its transactions](docs/TESTNET.md#round-35-a-launch-bound-to-a-roster), [the roster](https://androlic1.github.io/Shoal/#/roster/2)): the module refused a round with the roster's codes and one more of the opener's, refused the round while it lacked a member the keeper had just added, refused a round one ticket short and a round that closed in five minutes; then the 24 members took 48 tickets with proofs and the round made the token's first buy. [Round 26](https://androlic1.github.io/Shoal/#/round/26) ran earlier the same day with the rule one version weaker, which a reader of the code found wanting ([SECURITY_REVIEW.md](SECURITY_REVIEW.md#rosters-added-after-the-reviews)). The trust moves to the keeper and does not disappear: a code is not a person, and in both rounds the keeper is the author's own wallet. [THREAT_MODEL.md](THREAT_MODEL.md#an-insider-launch) says what a roster does and does not promise.

An observer with public data only ([`docs/observer-launch.json`](docs/observer-launch.json)) ties **0 of the 72** receiving addresses of those claims to a paying wallet. A day later the wallets claimed their remaining tickets as well; of all 144 receiving addresses the observer still ties none ([`docs/observer-launch-all.json`](docs/observer-launch-all.json), or the button on the round's page), and the figures below are of the first 72. 70 of the 72 claims carry the same relayer fee and the same gift, and nothing on the chain says which of those hold parts of one ticket. Two claims carry another fee, and the observer joins those two to each other by it, and to no paying wallet. They were the first two requests of the run, and were most likely quoted by the relayer's previous version, which priced by the moment; that cause is an inference, not a measurement. The relayer that sent the claims was handed each ticket's three claims together, so it knows which addresses belong to one holder; the chain does not. 24 of the 72 have acted since being paid and are still not tied; the other 48 have done nothing yet, and an address that has done nothing gives an observer nothing to test. The observer's best guess at the paying wallet is right 6.3% of the time, where a blind guess among the 24 wallets is right 4.2%. Its best guess at the owner group is right 25.0%, which is no better than a blind guess among the four equal groups.

What this evidence is. All wallets in this round are the author's own test wallets, funded through four separate wallets on purpose so that the observer's grouping by owner shows, and every claim went through one relayer that the author runs. Nobody independent has tried to break it. The claims were spread at random over 90 minutes, and 67 of the 72 payouts still came within two minutes of another; the 11 that waited and landed together are part of that number, and among the other 61 it is 56. The observer reports each. The round shows what the chain gives away about a launch of this shape. It does not show that a crowd came, or how strangers would behave.

An earlier launch still, round 5 with an older token also called TIDE, was run before the module held its opening round to the rules in step 2, and would not pass the rule of a tenth; it is described in [docs/TESTNET.md](docs/TESTNET.md#round-5-an-earlier-launch).

## In one minute

1. **[The live demo](https://androlic1.github.io/Shoal/#/demo).** One button: three demo wallets take tickets, the round buys once on OpenFour, and the shares are claimed to new addresses through a relayer. It ends with two lists side by side, the wallets that paid and the addresses that hold. No wallet extension is needed.
2. **[Round 21](https://androlic1.github.io/Shoal/#/round/21), the sealed launch.** Press **Try to join the two lists**: the page plays the observer against the round and shows what it could and could not tie. Press **Run the checks**: the browser rebuilds the round from the contract and reckons what the contract owes against what it holds.
3. **[Round 3](https://androlic1.github.io/Shoal/#/round/3), an open round.** Connect a demo wallet and take a ticket.
4. **[The sealed launch](https://androlic1.github.io/Shoal/#/launch).** One form and one button: Launch sends three transactions, one after the other, each confirmed in the wallet: create the token, open its round, name it as the opening round. A launch that stops part-way is finished from the same page with Continue.

## Where to look, by judging criterion

| Criterion (weight)             | What there is                                                                                                                                                                                                                                                                                                                                                                                                      | Where                                                                                                                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Privacy and threat model (30%) | Who sees what; a threat model by attacker; an observer program that tries to join payers to holders from public data and reports owner groups, receivers that never acted choices that set a claim apart and claims that share a rare fee; every threat with its test; five reviews                                                                                                                                | [What is hidden](#what-is-hidden-and-from-whom), [THREAT_MODEL.md](THREAT_MODEL.md), [docs/THREAT_TESTS.md](docs/THREAT_TESTS.md), [LIMITS.md](LIMITS.md), [SECURITY_REVIEW.md](SECURITY_REVIEW.md) |
| Ecosystem fit (25%)            | Every buy goes through OpenFour's Core; an OpenFour trade module of our own, registered on a developer-owned Registry and used in two launches, and taken from opening buy to migration on the official Core on a copy of BNB Chain; whole rounds with a live token of 9 of OpenFour's 15 presets; a page written for OpenFour's reviewer, with what OpenFour's developer kit asks for and what is not met         | [docs/OPENFOUR.md](docs/OPENFOUR.md), [docs/OPENFOUR_REVIEW.md](docs/OPENFOUR_REVIEW.md), `contracts/test/Fork.t.sol`, `contracts/test/SealedFork.t.sol`                                            |
| Innovation (20%)               | Paying into a launch separated from holding its token; a launch whose first buy is a pooled round for invited wallets; a launch bound to a roster kept by another address, so the opener does not write the list; invitations that name no wallet; vesting whose parts go to unlinked addresses; proofs that bind relayer, fee and a gift of fee coin; a count of who really buys first on Four.meme over 72 hours | [What is new](#prior-work-and-what-is-new), [docs/WHY.md](docs/WHY.md)                                                                                                                              |
| Execution (15%)                | Deployed on BNB Chain testnet with source verified on Sourcify; 230 contract tests that need no network and 20 more against live OpenFour, 120 library tests, end-to-end, relayer, observer and browser runs; 45 planted faults all caught                                                                                                                                                                         | [Checks](#checks), [docs/TESTS.md](docs/TESTS.md), [docs/TESTNET.md](docs/TESTNET.md)                                                                                                               |
| UX (10%)                       | A live site that needs no wallet: demo wallets, one button that runs a whole round on chain, an observer button and a check button on every finished round                                                                                                                                                                                                                                                         | [The live site](https://androlic1.github.io/Shoal/)                                                                                                                                                 |

## How a round works

A **round** is opened for one OpenFour token, with a fixed ticket size, a closing time and a price limit.

1. **Tickets.** Until the round closes, wallets take tickets. Every ticket costs the same. With the payment goes a commitment, the public half of a key made in the buyer's browser.
2. **One buy.** After the close the contract sends the whole pot to OpenFour's `buyByBudget` once. Every ticket gets the same number of tokens. If OpenFour cannot give at least the price limit per ticket, the buy is not made and every ticket is paid back in full to the wallet that paid.
3. **Claims.** A ticket's share is taken with a zero-knowledge proof of "I hold the key of one of this round's tickets, and it has not been used". The contract pays the address the proof names. A relayer sends the transaction, so the wallet that paid never appears next to the address that receives.

A round can also name invited wallets by address or invite privately by code, pay each share in parts over a schedule, cap the tickets per wallet, require a least number of wallets, name a runner for the buy, keep claims back for a time, and take its tickets in another asset where OpenFour prices the token in one. A holder can prove backing without showing a wallet (a backer pass), and can open exactly one ticket to an auditor (a disclosure). Each of these is described in [docs/FEATURES.md](docs/FEATURES.md).

The contract has no owner, no upgrade path and no pause. The opener of a round sets its terms and nothing more; it holds no key, gets no fee and cannot touch the money. The proofs are Semaphore v4, with its circuit, trusted setup and verifier unchanged. Shoal adds no cryptography of its own.

## What is hidden, and from whom

| Fact                                              | Anyone watching the chain         | The relayer                                                              | The round's opener                                    |
| ------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------- |
| That a wallet paid for tickets, and how many      | sees                              | sees                                                                     | sees                                                  |
| The buy, its price, the share per ticket          | sees                              | sees                                                                     | sees                                                  |
| That an address received a share                  | sees                              | sees                                                                     | sees                                                  |
| Which ticket a claim used                         | cannot                            | cannot                                                                   | cannot                                                |
| Which paying wallet is behind a receiving address | a guess among the round's tickets | a guess, unless it also learns the internet address the wallet paid from | a guess; by elimination if it holds the other tickets |
| The internet address a claim was sent from        | cannot                            | sees                                                                     | cannot                                                |

Two things a launch can hide, and they are not the same:

|                                                   | Order size before the buy                           | Who holds the token afterwards                                    |
| ------------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------- |
| A plain buy on the curve                          | public                                              | public: the buying wallet holds it                                |
| Encrypted orders (sealed bids, encrypted amounts) | hidden until the round settles                      | public: each buyer's wallet receives its fill, on record for good |
| Shoal                                             | public as ticket counts; every ticket the same size | hidden: nothing joins a paying wallet to a holding address        |

Encrypting the order protects the moment of the buy and leaves the buyer's wallet as the holder, to be watched and copied for as long as it holds. Shoal protects the holding. The two could be combined; nothing in Shoal stands in the way.

What can still give a holder away, in short: a small or lopsided round; paying wallets that share an owner; the time of a claim; what the new address does next; a claim sent from the paying wallet; a choice of relayer or gift that few others made, or a fee that differs from the others'. The relayer learns more than the chain shows: which claims were handed to it together. Each is set out in [THREAT_MODEL.md](THREAT_MODEL.md#what-narrows-the-guess), the observer measures each on any finished round, and [THREAT_MODEL.md](THREAT_MODEL.md) goes through every attacker in turn, including what a relayer, a node and the page's host each see.

## Shoal and OpenFour

- Shoal reads OpenFour's **Registry** for the Core, asks the **Core** whether a token is its own and still trading, buys with the Core's `buyByBudget`, and prices with OpenFour's **Tools**. Nothing is wrapped; the tokens are the token's own.
- `SealedOpening` is an ordinary OpenFour trade module. It has no key, works with one Shoal contract fixed in its code, lets exactly one round, named once and readable by anyone (`openingRound`), make the first buy, names that round only if its terms need ten wallets or more with none above a tenth, release shares in parts and end the round's buy before the seal ends, and opens by itself after at most 14 days if that round never buys.
- A whole round was run with a live token of every preset on the official Registry that had one trading: 9 of 15 work, tax tokens and other quote assets among them, none fail, and 6 could not be tried.
- On BNB Chain itself modules are registered by OpenFour after its review. What a reviewer would check, claim by claim with the test for each, is in [docs/OPENFOUR_REVIEW.md](docs/OPENFOUR_REVIEW.md).

Details, the preset table and the module's rules are in [docs/OPENFOUR.md](docs/OPENFOUR.md). Why this matters to Four.meme, with a count of who buys first there over 72 hours (8,822 launches; 59 addresses were early in 70% of the launches that had an early buyer), is in [docs/WHY.md](docs/WHY.md).

## On BNB Chain testnet

| What                                  | Address                                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Shoal                                 | [`0x031ea4f5fd069a66dc1439d3485a751e25b117f7`](https://testnet.bscscan.com/address/0x031ea4f5fd069a66dc1439d3485a751e25b117f7) |
| Semaphore verifier                    | [`0x2008cbfedaa936c6d9fe3a8f77b73447aee91b7e`](https://testnet.bscscan.com/address/0x2008cbfedaa936c6d9fe3a8f77b73447aee91b7e) |
| OpenFour Registry (developer-owned)   | [`0x6Fb1D17a9495B3A2D509012B0B0C2AF162f47335`](https://testnet.bscscan.com/address/0x6Fb1D17a9495B3A2D509012B0B0C2AF162f47335) |
| SealedOpening module (implementation) | [`0x7973f28a9ff46e02e1d50d132406e092cde0c84c`](https://testnet.bscscan.com/address/0x7973f28a9ff46e02e1d50d132406e092cde0c84c) |
| TIDE, the sealed launch's token       | [`0x5D81Eee4aFdC8704d4D22f4827ab5D5184685C8a`](https://testnet.bscscan.com/address/0x5D81Eee4aFdC8704d4D22f4827ab5D5184685C8a) |
| Hosted relayer                        | `https://shoal-relayer.shoal.workers.dev`                                                                                      |

The OpenFour contracts on the test network are OpenFour's own code on a developer-owned set, because OpenFour's public testnet set had no token to trade and takes tokens and modules only from OpenFour. A developer-owned Registry and Core is also the route OpenFour's developer kit prescribes for a new module: "Register only on a developer-owned Fork Registry (the one in your `fork.json`). Production networks are written by OpenFour after audit." (`developer/skills/openfour-developer/register.md` in `four-meme-community/openfour-docs`). Against the official Registry and Core, Shoal and the module are tested on a copy of BNB Chain.

The rounds that show something are listed with their transactions in [docs/TESTNET.md](docs/TESTNET.md): one that bought, one that failed and paid back, an open one, a round paid in a test dollar, a round with a runner and a wallet floor, an open round in test dollars, and the sealed launch with the two rounds that were refused its first buy, a stranger's and the creator's own second, and the round that was refused the name because it could buy after the seal. Two earlier launches are there too: round 17, made before the module had its rule on time, and round 5, made before it had any rules for an opening round. Visitors open further rounds from the site; the site reads every round from the contract. The same page gives what each step costs in gas, measured on round 21; at mainnet prices every step is under four cents.

## Checks

Needs Node 22 and [Foundry](https://book.getfoundry.sh/).

```bash
npm install
forge install foundry-rs/forge-std --no-git
BSC_RPC_URL=https://bsc-rpc.publicnode.com TOKEN=0xbaa810e59a711160cdfe55656efd007cbccadf6b npm run check
```

`npm run check` runs these steps in order, and nothing else:

1. formatting (`prettier --check`);
2. types of the library, the site and the relayer;
3. the 230 contract tests that need no network;
4. the 120 library tests;
5. the site build;
6. the 20 contract tests against the live OpenFour, on a copy of BNB Chain;
7. a whole round end to end against the live OpenFour (186 checks);
8. the relayer service over HTTP (87 checks);
9. the observer against a local round of 30 wallets (41 checks);
10. every flow of the site in a real browser (305 checks).

Steps 6 to 10 need `BSC_RPC_URL` and `TOKEN` and are skipped without them. Each of them talks to a public node and is tried a second time before it counts as failed. A step that fails prints the end of its output, the steps after it still run, and the command ends with a list of what failed and a non-zero status.

Two things are separate commands and are not part of `npm run check`:

- `npm run presets` runs a whole round with a live token of every OpenFour preset. It depends on which tokens are trading that day.
- `scripts/faults.sh` plants 52 faults, one at a time, and runs the tests against each: 45 in a copy of the contracts and 7 in a copy of the library, where the relayer's quote, the price it sends at and the observer live. A full run takes about three hours. Every fault was caught when it was last run: 33 before the module's rules for an opening round were written, the 3 that plant faults in those rules after, and the 9 newest, for the rule that the opening round buys before the seal ends, for the relayer's fixed quote and for the lowest price the relayer sends at, after those were written, and the 7 for rosters with the roster rule as it now stands. The other 36 have not been run again since the module changed.

What each part covers is in [docs/TESTS.md](docs/TESTS.md). To run the site against a local copy of BNB Chain, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#run-it), which also describes the layout of the repository, the relayer and what is simulated.

## Limits and misuse

The full lists are in [LIMITS.md](LIMITS.md) and [THREAT_MODEL.md](THREAT_MODEL.md#misuse). The ones that matter most:

- **Not audited.** The proof system is; the round contract has tests and reviews, and no external audit.
- **A claim hides among its round's tickets and no better.** Small or lopsided rounds hide little. The cap, the floor and the invitations all count addresses or invitation keys, not people.
- **An address that never acts proves nothing.** "Not tied" means something only for a receiver that has since done something an observer could test.
- **The round's buy can be traded around, within the price limit**, unless the round is the opening round of a sealed launch or names a runner that sends privately. An opening round has nobody in front of it; directly behind it anyone can buy, in the same transaction if they send the round's buy themselves.
- **One relayer sees every sitting.** It cannot tie a claim to a paying wallet, but it is handed the claims of one holder together and so knows which receiving addresses are one holder's.
- **Tokens that cannot be transferred wallet to wallet** before they graduate cannot be paid out.
- **Coin passed through a token of one's own.** Someone can create a token, fill a round for it, claim to new addresses and sell. The group stays tied: every coin that leaves that token's curve is the payers' coin, for anyone to see. Hidden is only which payer is behind which seller, and someone who holds every ticket hides among their own.
- **An insider launch.** A team can take the opening round of its own sealed launch and sell from addresses nobody can tie to it. The module makes that cost at least ten funded wallets, none above a tenth, with shares released over an hour or more, and the wallets that paid stay public with their funding. An opener can also let the named round fail and get an ordinary open launch when the sealed time ends. It does not prove ten people, and no third party vouches for the wallets.
- **The evidence is the author's own.** Every wallet in the test-network rounds and the one relayer are the author's. There is no second relayer and no Tor endpoint.
- **Privacy that can be opened.** A holder can open one ticket to an auditor or an exchange, and nobody else can.

## Prior work, and what is new

- **Semaphore v4** (PSE): the circuit, the verifier contract, the identity and proof libraries. Used unchanged.
- **zk-kit LeanIMT and Poseidon** for the tree. **OpenFour**: its Registry, Core and Tools interfaces. **viem, React, Vite, Foundry.**

Everything else in this repository was written for this hackathon: the round contract and its tests, the SealedOpening module, the library, the observer, the relayer, the site.

What we believe is new: a membership proof used to separate _paying into_ a launch from _holding_ its token, with one equal-price buy in between; a launch module that makes that pooled buy the token's first; proofs that bind relayer, fee and a gift of fee coin, so that a fresh address can be used without coin from its owner where the ticket is large enough to pay for the gift; and an observer that reports against the project's own rounds what the chain still gives away.

## Next milestone

1. Review and registration of the SealedOpening module by OpenFour, so that launches on BNB Chain can use it.
2. A public relayer on BNB Chain with a private endpoint, so that every round's buy stays out of the public mempool by default.
3. Relayers that price gas for rounds paid in another asset.
4. An external review of the round contract.

## Licence

MIT. See [LICENSE](LICENSE).
