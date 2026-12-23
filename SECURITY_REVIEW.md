# Security reviews

Two adversarial reviews of Shoal were made during the hackathon, each by a reviewer who had not written the code under review and was asked to break it. They are not an external audit. This file lists what they found and what was done, including what was left as it is.

## Review 1: the round contract and the relayer

Scope: `contracts/src/Shoal.sol`, `sdk/src/relay.ts`, `relayer/server.ts`. Question: can anyone take or lock money, and can anyone make a relayer lose money?

| Finding                                                                                | Severity             | What was done                                                                                                                                           |
| -------------------------------------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A recipient contract that burns gas when paid makes the relayer pay for it             | Medium, relayer only | Fixed. Gas is estimated, fixed and capped before sending; a recipient that needs more is refused. Tested end to end with a recipient built to burn gas. |
| A request can pass the relayer's simulation and fail when sent                         | Medium, relayer only | Fixed. The request is sent with the gas the check found, so a failure costs a bounded amount, and requests are served one at a time.                    |
| A round with tiny tickets pays a fee below the gas                                     | Medium, relayer only | Fixed. The fee must cover the relayer's part, the gas and any gift; a round too small for that is not served.                                           |
| The margin on a gift was checked when quoting but not when sending                     | Low, relayer only    | Fixed. The same rule is applied to the request itself.                                                                                                  |
| A ticket purchase seen before it is mined can be copied, and the original then fails   | Low                  | Left. The copied ticket belongs to the original buyer, who holds its key; the attacker pays for it. Described in the threat model.                      |
| The round's buy can be sandwiched inside its price limit                               | Known                | Left. The limit bounds it, and a sealed launch has nobody in front. Described in the threat model and the limits.                                       |
| The relayer's rate limit goes by connection address, which a proxy in front would hide | Low                  | Left, noted for whoever runs a relayer behind a proxy.                                                                                                  |

No way was found to take money from the contract or to lock it.

## Review 2: rounds paid in another asset, the per-wallet limit, the module's hooks

Scope: the changes to `contracts/src/Shoal.sol` that let a round be paid in the token's quote asset, the per-wallet limit, and what `SealedOpening` reads from Shoal. Question: can one round take another's money when rounds share assets, can payouts be made to fail for good, and is the arithmetic on balances safe?

| Finding                                                                                                                | Severity | What was done                                                                                             |
| ---------------------------------------------------------------------------------------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------- |
| If more than the pot arrives in the contract during the buy, the event's "spent" figure underflows and the buy reverts | Low      | Fixed. What arrives during the buy counts as left over for the tickets. Tested.                           |
| A token that cannot be transferred also holds back that round's unspent coin, since both are paid in one claim         | Low      | Left. Only rounds of such a token are affected; opening a round for one is advised against in the limits. |
| Division remainders stay in the contract                                                                               | Info     | Left. Less than one smallest unit per ticket.                                                             |

Checked and found sound, with tests written by the reviewer: five rounds sharing one asset as token, as quote and as the quote of a failed round, with buys and claims interleaved, all paid in full; the allowance to OpenFour is zero before and after every buy; a token or asset that lies about balances or re-enters can only hurt rounds that use it; the per-wallet count cannot overflow; a proof cannot be replayed across rounds or actions.

During the same pass we found one more ourselves: paying out a zero amount, or a zero fee to no relayer, would fail on tokens that refuse empty transfers. Fixed and tested with a strict token.

## Random sequences against the rules

`contracts/test/Invariant.t.sol` lets a crowd of five wallets make calls in random order: open rounds of every kind (native and quote asset, with and without a wallet cap, a wallet floor and a runner, with price limits the market meets and ones it may not), buy tickets, move time, move the price and the stock, run buys as any wallet, claim and refund with and without a relayer and a gift, send stray coin and tokens to the contract, and try three things that must never work: spending a ticket twice, using a proof made for another round, and a relayer fee over the cap. The crowd keeps its own count of who bought and what was sent astray. After every call the test checks that:

- the contract holds at least what it owes every unspent ticket, in coin, in each quote asset and in tokens, with everything sent astray set aside so that it cannot cover a shortfall;
- a round is bought only with enough tickets, enough wallets and at or above its price limit, and never by a stranger in its runner's five minutes;
- the wallets a round counted are exactly the different wallets that bought; no wallet is over a round's cap; the tree has one leaf per ticket; no buy is left open.

At the end of every run each remaining ticket is claimed or paid back and the test fails if one cannot be, or if anything is still owed.

Result: 2,000 runs of 200 calls each, 400,000 calls per rule, no rule broken and no ticket stuck. The default run in `npm run check` is 256 runs of 200 calls. Proofs are stood in for in this test; real proofs against the real verifier are in `Proofs.t.sol`.

Whether the test would notice a fault was checked by putting faults in: eight changes to a copy of the contract, one at a time (wallets counted too often, wallets counted too seldom, the unspent coin paid twice on a claim, a ticket allowed to be spent twice, the round of a proof not checked, the relayer's fee cap removed, the runner's time ignored, the wallet floor ignored). The test failed on all eight. The third review had found that an earlier version of it missed six of these.

What it does not reach: more than one token at a time, reentrancy (covered in `Shoal.t.sol`), assets that deliver less than was sent (covered there too), rounds near the largest sizes, and more than five wallets.

## After review 2: the module and the crowd floor

Changes made after the second review, each with tests:

| Change                                                | Why                                                                                                                        | Tests                                                                                                    |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| SealedOpening obeys one Shoal, fixed in its code      | A launch could be pointed at a look-alike contract that lets a chosen wallet buy first, while looking sealed               | `test_the_module_is_tied_to_one_shoal`                                                                   |
| SealedOpening refuses sells while sealed              | Nothing but the opening buy should trade before the launch opens                                                           | `test_nobody_sells_while_sealed`                                                                         |
| SealedOpening fails closed                            | A Shoal that reverts or answers with malformed data must not open a launch, and must not keep it shut past the sealed time | `test_a_shoal_that_cannot_be_read_opens_nothing`, `testFuzz_only_the_opening_buy_passes_a_sealed_launch` |
| A round can require a least number of wallets         | A round few wallets paid into hides little; the site only showed the number                                                | `test_too_few_wallets_fails_the_round_and_pays_back` and three more, and the random sequences above      |
| A relayer can make the buy through a private endpoint | The buy could be sandwiched inside its price limit (review 1, left open then)                                              | `scripts/relayer-test.ts`, with a stand-in endpoint that records what it is handed                       |

## Review 3: the wallet floor, the module's new code, the relayer's buys, the random-sequence test

Scope: the changes listed above. An independent reviewer tried to break them with proof-of-concept tests against mocks and against the deployed OpenFour Core on a copy of BNB Chain, and by putting faults into the contract to see whether the random-sequence test would notice. Nothing was found that takes or locks money. What was found:

| Finding                                                                                                                                                                                                                    | Severity | What was done                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| With a wallet floor, one wallet could take every ticket, fail the round and be paid back in full; repeated against a sealed launch until its time ran out, that hands over the first buy                                   | Medium   | Fixed. A round with a wallet floor must cap each wallet so that fewer wallets cannot take every ticket; `createRound` refuses otherwise. `test_a_wallet_floor_needs_a_cap_that_fewer_wallets_cannot_fill`                                                     |
| A private send does not stop a sandwich: anyone may make the buy, so a contract can buy, make the round's buy and sell in one transaction (shown against the real Core)                                                    | Medium   | Fixed for rounds that want it. A round can name a runner, the only address that may make the buy for five minutes after the close. `test_only_the_runner_makes_the_buy_at_first`, `test_a_stranger_cannot_wrap_the_buy_in_its_own_trade`. Documents corrected |
| The relayer's buy route: the pause between tries could be passed by writing the round's number differently or by asking twice at once; no bound on what it spends; a buy that never lands held up claims for three minutes | Medium   | Fixed. One pause per round, set before anything is queued; buys only for rounds that named the relayer as runner; a cap on buys per hour; a separate key and line for buys; a half-minute wait; a replaced transaction is reported as such                    |
| A launch could seal again if every buyer sold back before the sealed time ended                                                                                                                                            | Low      | Fixed. Shoal records that the opener's round has bought, and the module treats that as open for good. `test_a_launch_stays_open_once_its_round_has_bought`                                                                                                    |
| The random-sequence test missed six of thirteen faults put into the contract                                                                                                                                               | Low      | Fixed. See above; it now fails on each of them                                                                                                                                                                                                                |
| A line in the limits said sells are always allowed                                                                                                                                                                         | Info     | Removed                                                                                                                                                                                                                                                       |
| The private send still asks the public node to simulate the buy first                                                                                                                                                      | Info     | Left, and said here: the node sees a simulation, not a transaction                                                                                                                                                                                            |
| The live Core can be upgraded by its owner; the module relies on what it passes as the trader today                                                                                                                        | Info     | Left. Stated in the limits of the module                                                                                                                                                                                                                      |

Checked and found sound in that review: the round's state cannot flip after the close; a round that failed its floor cannot be bought; wallets are counted once; the module's copy reads the Shoal fixed in its code through the real Core; a creator's own buy at creation is refused by the module; Shoal never sells and reaches the Core only for the round it is buying; the seal ends by time without reading Shoal; the relayer's buy route can send nothing but that one call; the private path sends no transaction to the public node.

Not checked by anyone: real private endpoints on BNB Chain, and whether they drop or leak a transaction. The fixes made after this review have tests but have not themselves been reviewed by a second person.
