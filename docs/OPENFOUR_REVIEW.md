# SealedOpening: what a reviewer at OpenFour would check

`contracts/src/SealedOpening.sol` is a trade module for OpenFour. This page is written for whoever decides whether a module may be registered: what it does, what it can and cannot touch, where each claim is tested, and what is still open.

## What it does, in one paragraph

A token created with this module cannot be bought or sold until the round its opener runs on Shoal has made its one buy. That buy is the token's first trade, at one price for every ticket in the round. From then on the module lets every trade through and the token behaves like any other. If the round never buys, the seal ends by itself after the time the creator set, at most 14 days.

## Surface

| Question        | Answer                                                                                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Interfaces      | `IOpenFourTradeModule` (`init`, `descriptor`, `evaluate`, `getInitParams`) and `IOpenFourModuleSchema` (`moduleEncodeSchema`), as published by OpenFour.        |
| Tag             | `module.trade.shoal_sealed_opening_v2`                                                                                                                          |
| Parameters      | `opener` (address): the only address whose round can make the first buy. `sealedFor` (uint64, seconds, 1 to 1,209,600): after this the token opens to everyone. |
| Size            | 174 lines, one file, no inheritance beyond the two interfaces.                                                                                                  |
| State it writes | Only in `init`, once per copy: token, Core, opener, the time the seal ends, the raw parameters, the version. `evaluate` is `view`.                              |
| Funds           | Holds none, receives none, moves none. It has no payable function and never calls a token.                                                                      |
| Fees            | Returns no fee tiers. Whatever the preset's other modules charge is untouched.                                                                                  |
| Keys            | None. No owner, no admin, no pause, no upgrade. Nobody can lift, extend or re-apply a seal.                                                                     |
| Calls it makes  | Three `view` calls to one Shoal contract: `buying()`, `openerOf(id)`, `opened(token, creator)`. Nothing else.                                                   |
| Which Shoal     | Fixed in the module's code as an `immutable`, the same for every copy. Shoal itself has no owner and no upgrade.                                                |

## What `evaluate` decides

1. Wrong token for this copy: revert.
2. The seal is on when nothing has been raised, the sealed time has not run out, and Shoal does not record that the opener's round for this token has bought.
3. While the seal is on, one trade is allowed: a buy whose trader is Shoal, made while Shoal is in the middle of the buy of a round that the named opener created for this token. Every other buy and every sell is refused with `SealedUntilTheOpeningRound(sealedUntil)`.
4. Otherwise the trade is allowed with no limits of the module's own.

## Claims and where each is tested

Unit tests are in `contracts/test/SealedOpening.t.sol`; tests against the official Registry and Core on a copy of BNB Chain are in `contracts/test/SealedFork.t.sol`.

| Claim                                                                                         | Test                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A copy is set up once; the implementation itself can never be set up                          | `test_init_binds_and_cannot_be_repeated`, `test_the_implementation_cannot_be_initialized`                                                                                              |
| Zero addresses, a zero sealed time and one over 14 days are refused                           | `test_init_refuses_bad_settings`                                                                                                                                                       |
| The tag and the parameter schema are stable and match what `init` decodes                     | `test_descriptor_is_stable`, `test_schema_matches_the_params`                                                                                                                          |
| The official Core binds the module to the token it creates                                    | `test_fork_the_official_core_binds_the_module_to_the_token`                                                                                                                            |
| Nobody buys while sealed: a wallet, the opener's own wallet, any route into the Core          | `test_nobody_buys_while_sealed`, `test_fork_nobody_buys_before_the_opening_round`                                                                                                      |
| Nobody sells while sealed                                                                     | `test_nobody_sells_while_sealed`                                                                                                                                                       |
| The opener's round buys while sealed                                                          | `test_the_openers_round_buys_while_sealed`                                                                                                                                             |
| A round opened by anyone else, or the opener's round for another token, does not pass         | `test_a_round_by_someone_else_cannot_open_the_launch`, `test_the_openers_round_for_another_token_does_not_count`, `test_a_round_for_another_token_or_by_someone_else_does_not_open_it` |
| For any trader, any round number and any time, only the opening buy passes a sealed launch    | `testFuzz_only_the_opening_round_passes_the_seal`, `testFuzz_only_the_opening_buy_passes_a_sealed_launch`                                                                              |
| After the round has bought, the launch is open, and stays open even if every buyer sells back | `test_open_to_all_once_the_round_has_bought`, `test_a_launch_stays_open_once_its_round_has_bought`                                                                                     |
| The seal ends by time if the round never buys                                                 | `test_opens_by_itself_when_the_time_runs_out`, `test_fork_the_launch_opens_by_itself_if_the_round_never_buys`                                                                          |
| A token with this module is sealed by one Shoal and no look-alike                             | `test_the_module_is_tied_to_one_shoal`                                                                                                                                                 |
| If Shoal cannot be read, the trade fails and nothing opens; the seal still ends by time       | `test_a_shoal_that_cannot_be_read_opens_nothing`                                                                                                                                       |
| A copy asked about another token reverts                                                      | `test_wrong_token_is_rejected`                                                                                                                                                         |

Run them: `forge test --match-contract SealedOpening` and, with `BSC_RPC_URL` set, `forge test --match-contract SealedForkTest`.

## What has run on a real network

On BNB Chain testnet the module is registered on an OpenFour Registry that we own (the public one takes modules only from OpenFour), in a preset that is OpenFour's bonding preset with the trade slot changed to this module. The token TIDE was created with it through the real Core contract code. Its first buy was a Shoal round; the buys that wallets tried before it were refused by the Core. Addresses and transactions are in [TESTNET.md](TESTNET.md), and `npm run launch` repeats the whole sequence and checks each claim.

## What to weigh

- **The module trusts one external contract.** Its answer during the seal depends on Shoal. Shoal has no owner and no upgrade, and what the module reads is small: which round is buying now, who created it and for which token, and whether that round has bought. If Shoal were broken in a way that let anyone make it call the Core as the round, the seal could be passed early; the Core's own rules and prices would still hold, and the seal ends by time whatever Shoal says.
- **The seal is a refusal of trades, and a sealed launch looks stuck to a user who does not know.** The reason is returned as `revertData`; a front end should show it with the time the seal ends.
- **A creator chooses the opener.** The opener decides the round's terms: ticket size, cap per wallet, least number of wallets, the list of wallets that may take tickets if there is one, and how long after the buy claims open. A creator can name themself and run the opening round for chosen wallets only; that is what a sealed launch for invited wallets is. The list is public, in the round's `Invited` events, can be added to until the sale closes and cannot be shortened. The round is public and its terms are readable before anyone pays, and the module's tag tells anyone that a launch is sealed.
- **Nothing here hides the amount raised or the price.** The round's buy is one public trade.
- **Not reviewed by a third party.** Our own reviews are in `SECURITY_REVIEW.md`.

## What registration would need from us

1. Deploy Shoal and the module implementation on BNB Chain, with sources verified.
2. Hand over this page, the tests, and the fork tests' output against the block of the day.
3. Whatever OpenFour's own process asks beyond that; we have not seen it and claim nothing about it.
