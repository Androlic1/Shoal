# SealedOpening: what a reviewer at OpenFour would check

`contracts/src/SealedOpening.sol` is a trade module for OpenFour. This page is written for whoever decides whether a module may be registered: what it does, what it can and cannot touch, where each claim is tested, and what is still open.

## What it does, in one paragraph

A token created with this module cannot be bought or sold until one round on Shoal, which its opener names once on the module, has made its one buy. That buy is the token's first trade, at one price for every ticket in the round. From then on the module lets every trade through and the token behaves like any other. If the round never buys, the seal ends by itself after the time the creator set, at most 14 days.

## Surface

| Question        | Answer                                                                                                                                                                                       |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Interfaces      | `IOpenFourTradeModule` (`init`, `descriptor`, `evaluate`, `getInitParams`) and `IOpenFourModuleSchema` (`moduleEncodeSchema`), as published by OpenFour.                                     |
| Tag             | `module.trade.shoal_sealed_opening_v3`                                                                                                                                                       |
| Parameters      | `opener` (address): the only address whose round can make the first buy. `sealedFor` (uint64, seconds, 1 to 1,209,600): after this the token opens to everyone.                              |
| Size            | 174 lines, one file, no inheritance beyond the two interfaces.                                                                                                                               |
| State it writes | Only in `init`, once per copy: token, Core, opener, the time the seal ends, the raw parameters, the version. `evaluate` is `view`.                                                           |
| Funds           | Holds none, receives none, moves none. It has no payable function and never calls a token.                                                                                                   |
| Fees            | Returns no fee tiers. Whatever the preset's other modules charge is untouched.                                                                                                               |
| Keys            | None. No owner, no admin, no pause, no upgrade. Nobody can lift, extend or re-apply a seal. The opener can do one thing, once: name the opening round.                                       |
| Calls it makes  | Four `view` calls to one Shoal contract: `buying()` and `stateOf(id)` when a trade is judged; `openerOf(id)`, `stateOf(id)` and `roundOf(id)` when the opening round is named. Nothing else. |
| Which Shoal     | Fixed in the module's code as an `immutable`, the same for every copy. Shoal itself has no owner and no upgrade.                                                                             |

## What `evaluate` decides

1. Wrong token for this copy: revert.
2. The seal is on when nothing has been raised, the sealed time has not run out, and the opening round has not bought (`opened()`: a round is named and Shoal gives its state as bought).
3. While the seal is on, one trade is allowed: a buy whose trader is Shoal, made while Shoal is in the middle of the buy of the named opening round (`buying() == openingRound`, and a round is named). Every other buy and every sell is refused with `SealedUntilTheOpeningRound(sealedUntil)`.
4. Otherwise the trade is allowed with no limits of the module's own.

## The one function that writes

`nameOpeningRound(id)` sets `openingRound`. It is refused unless the caller is the opener given at creation, no round is named yet, Shoal says round `id` was created by the opener for this token, Shoal gives the round's state as open (tickets still sold), and the round's terms, read from Shoal's `roundOf(id)`, meet three rules: `minWallets` is at least 10; `maxPerWallet` is set and ten times it is no more than `minTickets`; and `parts` is at least 2 with the last part opening an hour or more after the buy (`claimDelay + (parts - 1) * partInterval >= 3600`). The four numbers are constants (`MIN_WALLETS`, `MAX_SHARE_DIVISOR`, `MIN_PARTS`, `MIN_RELEASE_TIME`), and `meetsOpeningRules(id)` gives the answer for any round. Shoal lets nobody change a round's terms and enforces the cap at each purchase and the floors at the buy. It writes one storage slot of the token's own copy and emits `OpeningRoundNamed(id)`. There is no way to clear or change it.

## Claims and where each is tested

Unit tests are in `contracts/test/SealedOpening.t.sol`; tests against the official Registry and Core on a copy of BNB Chain are in `contracts/test/SealedFork.t.sol`.

| Claim                                                                                         | Test                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A copy is set up once; the implementation itself can never be set up                          | `test_init_binds_and_cannot_be_repeated`, `test_the_implementation_cannot_be_initialized`                                                                                |
| Zero addresses, a zero sealed time and one over 14 days are refused                           | `test_init_refuses_bad_settings`                                                                                                                                         |
| The tag and the parameter schema are stable and match what `init` decodes                     | `test_descriptor_is_stable`, `test_schema_matches_the_params`                                                                                                            |
| The official Core binds the module to the token it creates                                    | `test_fork_the_official_core_binds_the_module_to_the_token`                                                                                                              |
| Nobody buys while sealed: a wallet, the opener's own wallet, any route into the Core          | `test_nobody_buys_while_sealed`, `test_fork_nobody_buys_before_the_opening_round`                                                                                        |
| Nobody sells while sealed                                                                     | `test_nobody_sells_while_sealed`                                                                                                                                         |
| The named round buys while sealed                                                             | `test_the_openers_round_buys_while_sealed`                                                                                                                               |
| A round opened by anyone else, or the opener's round for another token, does not pass         | `test_a_round_by_someone_else_cannot_open_the_launch`, `test_the_openers_round_for_another_token_does_not_count`, `test_no_other_round_that_has_bought_opens_it`         |
| A second round of the opener's own for the same token cannot make the first buy               | `test_a_second_round_by_the_opener_cannot_make_the_first_buy`, `test_fork_nobody_buys_before_the_opening_round`                                                          |
| The opening round is named once and never changed                                             | `test_the_opening_round_is_named_once`, `test_naming_the_round_is_announced`                                                                                             |
| Only the opener names it, and only their own round for this token that still sells            | `test_nobody_but_the_opener_names_the_opening_round`, `test_only_the_openers_own_round_for_this_token_can_be_named`, `test_a_round_that_no_longer_sells_cannot_be_named` |
| A round that fewer than ten wallets can fill cannot be named                                  | `test_a_round_that_fewer_than_ten_wallets_can_fill_cannot_be_named`, `test_fork_only_a_round_that_meets_the_rules_can_be_named`                                          |
| A round in which one wallet may hold more than a tenth cannot be named                        | `test_a_round_where_one_wallet_may_hold_more_than_a_tenth_cannot_be_named`, `test_fork_only_a_round_that_meets_the_rules_can_be_named`                                   |
| A round that releases every share at once, or all within the hour, cannot be named            | `test_a_round_that_releases_shares_at_once_cannot_be_named`, `test_fork_only_a_round_that_meets_the_rules_can_be_named`                                                  |
| For any terms, a round is named if and only if it meets every rule                            | `testFuzz_only_a_round_that_meets_every_rule_is_named`, `test_the_rules_are_fixed_in_the_code`                                                                           |
| The module reads a round exactly as Shoal returns it                                          | `test_the_module_reads_a_round_as_shoal_returns_it`, `test_fork_only_a_round_that_meets_the_rules_can_be_named`                                                          |
| Until a round is named nothing buys, the opener's rounds included                             | `test_until_a_round_is_named_nothing_buys`, `test_fork_a_round_the_opener_did_not_name_cannot_buy_first`                                                                 |
| After the named round fails, no round takes its place and only the time opens the token       | `test_after_a_failed_opening_round_only_the_time_opens_the_launch`, `test_fork_after_a_failed_opening_round_the_token_opens_only_by_time`                                |
| For any trader, any round number and any time, only the opening buy passes a sealed launch    | `testFuzz_only_the_opening_round_passes_the_seal`, `testFuzz_only_the_opening_buy_passes_a_sealed_launch`                                                                |
| After the round has bought, the launch is open, and stays open even if every buyer sells back | `test_open_to_all_once_the_round_has_bought`, `test_a_launch_stays_open_once_its_round_has_bought`                                                                       |
| The seal ends by time if the round never buys                                                 | `test_opens_by_itself_when_the_time_runs_out`, `test_fork_the_launch_opens_by_itself_if_the_round_never_buys`                                                            |
| A token with this module is sealed by one Shoal and no look-alike                             | `test_the_module_is_tied_to_one_shoal`                                                                                                                                   |
| If Shoal cannot be read, the trade fails and nothing opens; the seal still ends by time       | `test_a_shoal_that_cannot_be_read_opens_nothing`                                                                                                                         |
| A copy asked about another token reverts                                                      | `test_wrong_token_is_rejected`                                                                                                                                           |

Run them: `forge test --match-contract SealedOpening` and, with `BSC_RPC_URL` set, `forge test --match-contract SealedForkTest`.

## What has run on a real network

On BNB Chain testnet the module is registered on an OpenFour Registry that we own (the public one takes modules only from OpenFour), in a preset that is OpenFour's bonding preset with the trade slot changed to this module. The token REEF (`0xe34a62fd28D4ed5b962e67Def0A78594c7e6F3df`) was created through the real Core contract code with this module (tag `module.trade.shoal_sealed_opening_v3`, implementation `0xe3582767c3d1b7390484065622d8cc6f8b40763f`). The module refused to name a round that a few wallets could fill and named round 17, which meets its rules. The token's first buy was that round; the buys that wallets and two other rounds tried before it were refused by the Core. An earlier token, TIDE, carries the module as it was before the rules on the opening round's wallets and shares (`..._v2`). Addresses and transactions are in [TESTNET.md](TESTNET.md), and `npm run launch` repeats the whole sequence and checks each claim.

## What to weigh

- **The module trusts one external contract.** Its answer during the seal depends on Shoal. Shoal has no owner and no upgrade, and what the module reads is small: which round is buying now, who created it and for which token, and whether that round has bought. If Shoal were broken in a way that let anyone make it call the Core as the round, the seal could be passed early; the Core's own rules and prices would still hold, and the seal ends by time whatever Shoal says.
- **The seal is a refusal of trades, and a sealed launch looks stuck to a user who does not know.** The reason is returned as `revertData`; a front end should show it with the time the seal ends.
- **The opener can leave the launch without an opening round.** If no round is named, or the named one fails, the token has no pooled first buy and opens to everyone when the sealed time ends. That costs nobody money and is visible on chain the whole time.
- **The rules on the opening round count wallets, not people.** Ten wallets, none above a tenth, shares in parts over an hour: an opener with ten prepared wallets meets all of it. The rules set a cost and leave the paying wallets and their funding on the public record; they are not an identity check, and the module has no slot for a list set by a third party such as the launchpad. The numbers are constants, so OpenFour could ask for larger ones before registering.
- **A creator chooses the opener.** Within those rules the opener decides the round's terms: ticket size, cap per wallet, least number of wallets, the list of wallets that may take tickets if there is one, and how long after the buy claims open. A creator can name themself and run the opening round for chosen wallets only; that is what a sealed launch for invited wallets is. The list is public, in the round's `Invited` events, can be added to until the sale closes and cannot be shortened. The round is public and its terms are readable before anyone pays, and the module's tag tells anyone that a launch is sealed.
- **Nothing here hides the amount raised or the price.** The round's buy is one public trade.
- **Not reviewed by a third party.** Our own reviews are in `SECURITY_REVIEW.md`.

## What registration would need from us

1. Deploy Shoal and the module implementation on BNB Chain, with sources verified.
2. Hand over this page, the tests, and the fork tests' output against the block of the day.
3. Whatever OpenFour's own process asks beyond that; we have not seen it and claim nothing about it.
