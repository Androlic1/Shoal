# Shoal

Buy an OpenFour token together, in one buy, at one price. Then take your share to any address with a zero-knowledge proof that says "one of this round's tickets" and never which.

Built for the Four.meme track, "Private Moves, Public Memes", of the BNB Chain Privacy Hackathon.

- Live site: _added at deployment_
- Demo video: _added at submission_
- Contract: [`0xd4dd05c35c4f1787bddfa7a9b1952eba9868f922`](https://testnet.bscscan.com/address/0xd4dd05c35c4f1787bddfa7a9b1952eba9868f922) on BNB Chain testnet, see [On BNB Chain testnet](#on-bnb-chain-testnet)

## The problem

Buying a memecoin on a bonding curve is public twice over.

Before the buy, a pending order tells everyone that a wallet is about to buy and how much. On a curve, whoever gets in front pays less and the buyer pays more. After the buy, the chain shows which wallet holds what, for good. A holder who is known for one wallet is known for every token in it: people copy the wallet, trade against it, or come asking.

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
- **Check it yourself.** Every round page has a button that reads all tickets from the contract, rebuilds the round's tree in the browser, and sets what the contract owes over all rounds against what it holds.
- **Ticket keys you cannot lose by accident.** By default the key comes from one wallet signature, so the same wallet finds its tickets again on any device. Someone who wants a key that does not depend on the wallet can use a random key file instead.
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

The opener of a round is only the wallet that set its terms. It holds no key, gets no fee and cannot touch the money. The same goes for whoever presses the buy button. There is no operator, and the contract has no owner.

### How others verify that the rules were kept

- The contract is the only actor. It has no owner, no upgrade path and no pause. A round's terms are fixed when it opens.
- Every ticket is readable from the contract (`ticketsOf`). Anyone can rebuild the tree and compare it with the root the proofs are checked against. The site does this in the browser; `sdk/src/audit.ts` does it from a script.
- One ticket, one payout. Every spend proof carries a nullifier that is the same for the same ticket in the same round and says nothing about the ticket. The contract refuses one it has seen.
- A proof is bound to what it pays. It signs the action, the recipient, the relayer, the fee and the gift, for one round of one contract on one chain. A relayer or anyone else who changes any of them gets a proof that no longer verifies.
- The buy either meets the price limit for every ticket or does not happen.
- The proofs are Semaphore v4: the circuit, the trusted setup and the on-chain verifier are the audited ones, unchanged. Shoal adds no cryptography of its own.

### Threat model

| Who                                | What they can try                                                      | What happens                                                                                                                                                              |
| ---------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A chain observer                   | Link a receiving address to a paying wallet                            | Sees both sets; the proof gives nothing to join them. What is left is timing, amounts and later behaviour, listed below.                                                  |
| A relayer                          | Redirect a payout, raise its fee, keep the gift                        | All three are signed by the proof; the contract rejects the change.                                                                                                       |
| A relayer                          | Censor a claim                                                         | Can refuse. The holder uses another relayer or sends the claim directly; the money cannot be taken or frozen.                                                             |
| A relayer                          | Log who connects                                                       | Sees the internet address and the receiving address, not the ticket. Use a VPN or Tor if that matters.                                                                    |
| Someone who saw a claim            | Replay it, or use the same ticket in another round or on another chain | The nullifier is used; the scope names chain, contract and round.                                                                                                         |
| A front-runner                     | Push the price up before the round's buy and sell into it              | The buy is public and can be front-run. The price limit bounds the loss: past it, the buy is not made and tickets are paid back. A sandwich within the limit is possible. |
| The round's opener                 | Set bad terms                                                          | Terms are public before anyone pays. The site shows the price limit against OpenFour's live quote.                                                                        |
| A token with a transfer hook       | Re-enter the contract during a payout                                  | State is written before any transfer, and the contract is guarded against re-entry.                                                                                       |
| A token that taxes transfers       | Leave the contract short                                               | The share per ticket is what the contract actually received, measured by its balance.                                                                                     |
| Whoever presses the buy button     | Choose the moment                                                      | Anyone can press it, in a window that the round fixes. The price limit holds whoever presses.                                                                             |
| Someone asking for proof of origin | Demand the holder's whole history                                      | The holder opens one ticket with a disclosure. Each ticket has its own secret, so the rest stays closed.                                                                  |
| A future quantum computer          | Open today's records                                                   | See below.                                                                                                                                                                |

### What can still give a holder away

- **A small round.** A claim hides among the round's tickets. If one wallet bought nine of ten, nine of ten claims are that wallet's. The site shows the size of the set on every round.
- **Timing.** The first claim after a buy stands out. Claims have no deadline.
- **What happens next.** If the new address sends its tokens to the paying wallet, or is funded from it, the link is back. Several tickets claimed to one address are seen to belong together.
- **Sending the claim yourself.** Without a relayer the sender is public. The site warns before this.
- **Ticket counts.** How many tickets a wallet bought is public. Only which claims are its own is not.

### If a quantum computer arrives

Which ticket a claim used is hidden by the zero-knowledge property of the proof and by a hash, not by a problem such a machine solves. A recording of today's chain does not give it up later, provided the ticket key itself stays secret. A ticket key derived from a wallet signature is as secret as that wallet's key, which a quantum computer could recover; a random ticket key file does not depend on the wallet at all, and the site offers both.

Forging a proof is another matter. Groth16 rests on elliptic-curve pairings, as do the chain's own signatures. A forger could drain a round's unclaimed money. That risk exists only while money sits unclaimed, and it is the same class of risk the chain itself carries. Shoal does not claim to be post-quantum secure; it claims that the privacy of past claims does not expire.

## Where OpenFour comes in

Shoal is built on OpenFour as it is deployed, through its public interfaces:

- It reads the **Registry** for the Core (`openFourCore()`).
- `createRound` asks the **Core** (`tokens(token)`) whether the token is OpenFour's own, not paused, priced in BNB, and whether its vault is still in the trading phase. Anything else is refused.
- `execute` makes the round's buy with the Core's `buyByBudget`, with the price limit as `minAmountOut`, and takes whatever BNB the Core returns as unused.
- The site and the relayer price buys and gifts with OpenFour's **Tools** (`estimateBuyByBudget`, `estimateSell`).

The tokens are the token's own; nothing is wrapped. They leave the contract only to addresses that proofs name.

The path further into OpenFour: a round is a launch mechanism in the sense of the OpenFour Hub. OpenFour presets are built from modules, and a trade module decides who may buy and when. A Shoal trade module would make a sealed, equal-price first buy part of a launch itself: for the first minutes only the round contract may buy, so the opening allocation is fair by construction and private to claim. Module registration goes through OpenFour's review, so this is the next milestone and not part of this submission.

## Architecture

```
contracts/src/Shoal.sol        the round contract: tickets, the buy, claims, refunds, passes
contracts/src/interfaces/      the parts of OpenFour's interfaces that Shoal calls
sdk/src/                       TypeScript library: ticket keys, proofs, reads, writes, relaying, audit
relayer/server.ts              the relayer as an HTTP service
web/                           the site (React, Vite); talks to the chain directly, no backend
scripts/                       local setup, end-to-end runs, the check script
```

- **Contract.** About 8 KB of bytecode. Rounds keep their tickets in an incremental Merkle tree (zk-kit LeanIMT, Poseidon). Proofs are checked by Semaphore's verifier. No owner, no upgrade, no pause, no fee to anyone but an optional relayer the claimer chose.
- **Limits fixed in the contract.** 2 to 4,095 tickets a round; up to 32 tickets a call; ticket sale up to 30 days; buy window 10 minutes to 7 days; relayer fee at most 10% of a payout.
- **Keys.** One 32-byte secret per wallet, from a signature over a message that names the chain and the contract, or random. Each ticket's key is derived from it by round and number, so nothing has to be stored per ticket.
- **Proofs** are made in the browser in about a second. The proving files are served with the site.
- **Relayer.** Checks a request, simulates it, sends it, one at a time. It prices a gift by what OpenFour would pay for the tokens it takes. It holds no user funds.

## On BNB Chain testnet

| What                           | Address                                                                                                                        |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| Shoal                          | [`0xd4dd05c35c4f1787bddfa7a9b1952eba9868f922`](https://testnet.bscscan.com/address/0xd4dd05c35c4f1787bddfa7a9b1952eba9868f922) |
| Semaphore verifier             | [`0x1dd6c87c3fb324cd78081ffcbed33898e2584af9`](https://testnet.bscscan.com/address/0x1dd6c87c3fb324cd78081ffcbed33898e2584af9) |
| OpenFour Registry              | [`0x6Fb1D17a9495B3A2D509012B0B0C2AF162f47335`](https://testnet.bscscan.com/address/0x6Fb1D17a9495B3A2D509012B0B0C2AF162f47335) |
| REEF, a test token on OpenFour | [`0x1e6B1692e57516e7CA97333D38677Db52283fA36`](https://testnet.bscscan.com/address/0x1e6B1692e57516e7CA97333D38677Db52283fA36) |

The OpenFour contracts here are OpenFour's own code. Its public testnet set had no token to trade, so this set was made with the fork-deploy kit from OpenFour's developer repository, which creates a developer-owned copy from the implementations already on chain, and REEF was created on it with the kit's test-token script. Shoal talks to it exactly as it talks to OpenFour on BNB Chain, which the fork tests check against the live contracts.

Three rounds are there to look at: one that bought, one that failed and pays back, and one that is open. The demo wallets and the demo relayer on this network use published test keys that hold only free test coin; `scripts/deploy.ts` refuses to make such keys on a network with real coin. The whole deployment can be repeated with `scripts/deploy.ts`; its header lists the settings.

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

| What                                    | How                                                                                                                                                                                             |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract, 55 tests                      | Foundry. Every rule and every refusal, two fuzz tests for solvency, and ten tests with real Semaphore proofs against the real verifier.                                                         |
| Contract against live OpenFour, 3 tests | Foundry on a copy of BNB Chain: a round buys a real OpenFour token through the real Core and pays it out through proofs; an unmeetable limit pays back; an unknown token is refused.            |
| Library, 19 tests                       | Vitest. Keys, what proofs sign, real proofs, passes, disclosures, fees.                                                                                                                         |
| End to end                              | A script plays three buyers, the buy, relayed claims with and without a gift, what a relayer must refuse, a disclosure, a pass, a failed round, and the audit, against live OpenFour on a copy. |
| Relayer service                         | Over HTTP: quotes, sends, refusals, size and rate limits, two identical requests at once.                                                                                                       |
| Site                                    | Playwright drives every flow in a real browser: tickets, the buy, claims through the relayer and directly, refunds, pass, disclosure, audit, opening a round, the live demo, bad input.         |

Without `BSC_RPC_URL` and `TOKEN` the first three run and the rest are skipped.

## What is simulated

- The local setup and the tests run on a private copy of BNB Chain. OpenFour there is the real, deployed OpenFour; the token is a real OpenFour token; only the coin is not real.
- On a test network the site carries demo wallets and a built-in relayer whose keys are published in the page, so that anyone can watch without a wallet. On a network with real coin neither exists; the relayer is the separate service in `relayer/`.
- Contract unit tests use mock OpenFour contracts (`contracts/test/mocks`) to reach cases the live one does not offer on demand, such as a taxed token or a re-entering one.

## How a relayer protects itself

A relayer pays gas for strangers, so it checks every request before it sends anything. The fee must be worth its own part, the gas and any gift with a margin, priced by what OpenFour would pay for the tokens now. A round whose tickets are too small to pay for the gas is not served; its holders claim from a wallet. Gas is fixed before sending and capped, so a recipient that runs code when it is paid cannot make the relayer pay for more than the cap; a recipient that needs more is refused. These rules are in `sdk/src/relay.ts` and are tested end to end, with a recipient built to burn gas.

## Known limitations

- **BNB-priced tokens only.** Tokens that OpenFour prices in another asset (some Stock Meme presets) are refused for now. The buy path is the same; the round would hold an ERC-20 pot.
- **Tokens that cannot be transferred wallet to wallet** before they graduate cannot be paid out. OpenFour's standard preset allows transfers; a preset that locks them does not fit. Do not open a round for such a token: its buy would succeed and its claims would fail until the token graduates.
- **The buy can be front-run within the price limit.** A private mempool for the one buy transaction removes most of this and needs no change to the contract.
- **Rounding.** A pot's tokens divide by the ticket count; the remainder, below one ticket's smallest unit times the ticket count, stays in the contract.
- **Anti-sniper and per-wallet limits.** Where a token limits how much one address may buy early, the round is one address and may be refused; the round then fails and pays back.
- **Not audited.** The proof system is; the round contract has tests and no audit.

## Misuse risks

- **Hiding the source of funds.** A round that fails pays BNB back to any address, so a round opened with terms that cannot be met could be used to pass BNB through. What limits this: deposits are public and in fixed ticket sizes, rounds are short-lived, the hiding set is only that round's tickets, and relayers can and should refuse requests they are not allowed to serve. A deployment that needs more can run a screening relayer and a front end that lists only rounds it has checked; the contract leaves room for both without owning either.
- **Hiding insiders.** A team could buy its own launch through a round. It hides which address got what, not that the round bought, how much, or at what price, and every ticket paid the same.
- **A disclosure in the wrong hands.** It holds the opened ticket's secret. The payout is already made, so nothing can be taken, but the reader could make backer passes from that ticket, and the link it shows is shown for good. The site refuses to open a ticket that is not paid out yet.
- **Sybil passes.** A backer pass proves one ticket, not one person. A wallet with ten tickets can make ten passes.

## Prior work, and what is new here

- **Semaphore v4** (PSE): the circuit, the verifier contract, the identity and proof libraries. Used unchanged.
- **zk-kit LeanIMT and Poseidon** for the tree.
- **OpenFour**: its Registry, Core and Tools interfaces, from the public documentation repository.
- **viem, React, Vite, Foundry.**

Everything else in this repository was written for this hackathon: the round contract and its tests, the library, the relayer, the site.

What we believe is new: using a membership proof to separate _paying into_ a launch from _holding_ its token, with one equal-price buy in between; proofs that bind relayer, fee and a fee-coin gift, so that a fresh address can be made usable without ever being funded by its owner; a pass that proves backing without a wallet; and a disclosure that lets the holder, and only the holder, open one ticket to one reader.

## Next milestone

1. A Shoal trade module for OpenFour, so that a launch can open with a sealed, equal-price round as its first buy.
2. Rounds for tokens priced in other assets.
3. Sending the buy through a private mempool by default.
4. An external review of the round contract.

## Licence

MIT. See [LICENSE](LICENSE).
