# Architecture, running it, and the relayer

```
contracts/src/Shoal.sol        the round contract: tickets, the buy, claims, refunds, passes
contracts/src/SealedOpening.sol  an OpenFour trade module: the launch stays shut until the one round its opener named has bought
contracts/src/interfaces/      the parts of OpenFour's interfaces that Shoal calls
contracts/src/demo/            a test dollar for test networks, not part of Shoal
sdk/src/                       TypeScript library: ticket keys, proofs, reads, writes, relaying, audit
relayer/server.ts              the relayer as an HTTP service
relayer/worker.ts              the same relayer as a Cloudflare Worker; held requests are kept and sent by its alarm
web/                           the site (React, Vite); talks to the chain directly, no backend
scripts/                       local setup, end-to-end runs, the check script
```

- **Contract.** About 17 KB of bytecode. Rounds keep their tickets in an incremental Merkle tree (zk-kit LeanIMT, Poseidon), and their private invitations in a second one. Proofs are checked by Semaphore's verifier. No owner, no upgrade, no pause, no fee to anyone but an optional relayer the claimer chose.
- **Limits fixed in the contract.** 2 to 4,095 tickets a round; up to 32 tickets a call; ticket sale up to 30 days; buy window 10 minutes to 7 days; claims kept back at most 30 days after the buy; a share in at most 8 parts over at most 365 days; at most 300 wallets invited by address in one call, 100 private invitations in one call and 4,095 a round; relayer fee at most 10% of a payout, counted per part.
- **Keys.** One 32-byte secret per wallet, from a signature over a message that names the chain and the contract, or random. Each ticket's key is derived from it by round and number, so nothing has to be stored per ticket. The key of a wallet's private invitation is derived from the same secret; its commitment, written as a short code, is what the invited person sends to an opener.
- **Proofs** are made in the browser in about a second. The proving files are served with the site.
- **Relayer.** Checks a request, simulates it, sends it, one at a time. Its fee and gift for a part of a round are fixed, reckoned from what the round paid; it sends only while the tokens it takes sell on OpenFour for the coin it lays out. It holds no user funds. It runs as a Node service (`relayer/server.ts`) or as a Cloudflare Worker (`relayer/worker.ts`); the live site uses the Worker, which keeps a held request in storage and sends it by itself at the chosen moment, with no tab or process left open.

## Run it

Needs Node 22 and [Foundry](https://book.getfoundry.sh/).

```bash
npm install
forge install foundry-rs/forge-std --no-git

# a local copy of BNB Chain with the live OpenFour on it
anvil --fork-url https://bsc-rpc.publicnode.com --port 8547 --block-time 1 &

# the contract, demo wallets and nine sample rounds; TOKEN is any token trading on OpenFour
TOKEN=0xbaa810e59a711160cdfe55656efd007cbccadf6b npm run local

# the site
cd web && VITE_NETWORK=local npx vite
```

Open the address Vite prints. "Connect" offers three demo wallets, so no wallet extension is needed. "Live demo" runs a whole round on one button.

Nothing is sent to the real network: `anvil` keeps a private copy.

## What is simulated

- The local setup and the tests run on a private copy of BNB Chain. OpenFour there is the real, deployed OpenFour; the token is a real OpenFour token; only the coin is not real.
- On a test network the site carries demo wallets whose keys are published in the page, so that anyone can watch without a wallet. Its relayer there is a hosted one, the Worker in `relayer/worker.ts` at `https://shoal-relayer.shoal.workers.dev`, whose key is not in the page; a build with no relayer address falls back to a relayer inside the page with a published key. On a network with real coin there are no demo wallets and no relayer in the page.
- Contract unit tests use mock OpenFour contracts (`contracts/test/mocks`) to reach cases the live one does not offer on demand, such as a taxed token or a re-entering one.

## How a relayer protects itself

A relayer pays gas for strangers, so it checks every request before it sends anything. The quote is its own part of the share plus tokens for the gas and any gift, at the price the round bought at with a quarter on top, the same whenever it is asked. A request is sent only if the tokens above the relayer's own part sell on OpenFour now for at least the gas and the gift. A round whose tickets are too small to pay for the gas is not served; its holders claim from a wallet. Gas is fixed before sending and capped, so a recipient that runs code when it is paid cannot make the relayer pay for more than the cap; a recipient that needs more is refused. These rules are in `sdk/src/relay.ts` and are tested end to end, with a recipient built to burn gas. A relayer started with `MAX_DELAY` also holds claims for later: it checks a request in full before it agrees to hold it and again when it sends, holds at most 500 at a time, and tells only the holder of a random handle what became of a request.

## What the relayer answers

| Request                                  | Answer                                                                                                                                                                                                                                                                  |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /info`                              | The chain, the Shoal contract it serves, its own address, its fee, the gift it offers, whether it makes buys, and the longest it holds a claim.                                                                                                                         |
| `GET /quote?round=N&action=claim&gift=1` | The fee and the gift for a claim of that round now. With `&part=P` (0 to 7) it is the quote for that part of a share, priced against the part. For a part that is not open right after the buy it also gives `claimsOpenAt`, the time from which the claim is accepted. |
| `POST /relay`                            | Sends a claim. With `within`, a number of seconds, it checks the request in full, holds it and sends it at a random moment inside that span, and answers with a handle.                                                                                                 |
| `GET /held?id=...`                       | What became of a held request, for whoever has its handle.                                                                                                                                                                                                              |
| `POST /run`                              | Makes the buy of a round that named this relayer as runner, if it was started to make buys.                                                                                                                                                                             |

A relayer does not send refunds: a failed round pays each wallet back to itself, by a call that anyone may send from a wallet.

A request to `POST /relay` for a round that pays in parts carries `part`; without it the first part is meant. A relayer holds a claim only if it opens within 35 days, and refuses one that opens later, to be made nearer its time.

In a round whose claims are not open yet, a claim to be sent at once is refused, and the answer names the time claims open. A claim handed over to be held is accepted before that time; its random moment is counted from the time claims open, never before it. So a crowd can hand in its claims right after the buy and close the page, and the claims go out spread over the span each holder named, starting when the round allows it.
