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

`contracts/test/Invariant.t.sol` lets a crowd of five wallets make calls in random order: open rounds of every kind (native and quote asset, with and without a wallet cap and a wallet floor, with price limits the market meets and ones it may not), buy tickets, move time, move the price and the stock, run buys, claim and refund with and without a relayer and a gift, and send stray coin and tokens to the contract. After every call it checks that:

- the contract holds at least what it owes every unspent ticket, in coin, in each quote asset and in tokens;
- a round is bought only with enough tickets, enough wallets and at or above its price limit;
- no wallet is over a round's cap, no ticket is spent twice, the tree has one leaf per ticket, and no buy is left open.

At the end of every run each remaining ticket is claimed or paid back and the test fails if one cannot be, or if anything is still owed.

Result: 2,000 runs of 200 calls each, 400,000 calls per rule, no rule broken and no ticket stuck. The default run in `npm run check` is 256 runs of 200 calls. Proofs are stood in for in this test; real proofs against the real verifier are in `Proofs.t.sol`.

## After review 2: the module and the crowd floor

Changes made after the second review, each with tests:

| Change                                                | Why                                                                                                                        | Tests                                                                                                    |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| SealedOpening obeys one Shoal, fixed in its code      | A launch could be pointed at a look-alike contract that lets a chosen wallet buy first, while looking sealed               | `test_the_module_is_tied_to_one_shoal`                                                                   |
| SealedOpening refuses sells while sealed              | Nothing but the opening buy should trade before the launch opens                                                           | `test_nobody_sells_while_sealed`                                                                         |
| SealedOpening fails closed                            | A Shoal that reverts or answers with malformed data must not open a launch, and must not keep it shut past the sealed time | `test_a_shoal_that_cannot_be_read_opens_nothing`, `testFuzz_only_the_opening_buy_passes_a_sealed_launch` |
| A round can require a least number of wallets         | A round few wallets paid into hides little; the site only showed the number                                                | `test_too_few_wallets_fails_the_round_and_pays_back` and three more, and the random sequences above      |
| A relayer can make the buy through a private endpoint | The buy could be sandwiched inside its price limit (review 1, left open then)                                              | `scripts/relayer-test.ts`, with a stand-in endpoint that records what it is handed                       |

These changes have not had a third independent review yet.
