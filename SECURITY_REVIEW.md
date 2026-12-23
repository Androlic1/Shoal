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
