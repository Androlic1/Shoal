# Shoal and OpenFour

Shoal is built on OpenFour as it is deployed, through its public interfaces:

- It reads the **Registry** for the Core (`openFourCore()`).
- `createRound` asks the **Core** (`tokens(token)`) whether the token is OpenFour's own, not paused, and whether its vault is still in the trading phase, and what it is priced in. Anything else is refused.
- `execute` makes the round's buy with the Core's `buyByBudget`, with the price limit as `minAmountOut`, and keeps for the tickets whatever the Core leaves unspent. For a token priced in another asset it allows the Core exactly the pot for that one call and withdraws the allowance in the same transaction.
- The site and the relayer price buys and gifts with OpenFour's **Tools** (`estimateBuyByBudget`, `estimateSell`).

The tokens are the token's own; nothing is wrapped. They leave the contract only to addresses that proofs name.

## Which OpenFour launches it works with

A round is not written for one kind of token. `npm run presets` takes every preset on the official OpenFour Registry, finds a live token of that preset among the Core's recent trades, and runs a whole round with it on a copy of BNB Chain: two wallets take tickets, the round buys once through the official Core, one ticket is claimed to a new address with a real proof, what arrived is compared with what the contract says a ticket got, and the round is audited. The result at block 141088419 ([`docs/presets.json`](presets.json)):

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

## A launch that opens with a round: the SealedOpening module

OpenFour presets are built from modules, and the trade module decides who may buy and when. `contracts/src/SealedOpening.sol` is such a module, written to OpenFour's trade-module interface. A token created with it cannot be bought by anyone until one round on Shoal, the opening round, has made its one buy, at one price for every ticket. After that buy it trades like any other OpenFour token.

- The opening round is one round. The launch's opener names it on the token's module with `nameOpeningRound(id)`: once, only a round the opener created on Shoal for this token, and only while its tickets are still sold. It cannot be changed afterwards, and `openingRound()` gives it to anyone. Until a round is named, nothing buys.
- Not every round can be named. The module reads the round's terms from Shoal and refuses one that a few wallets could fill or that pays out at once: the round must need at least 10 different wallets, let no wallet take more than a tenth of the fewest tickets it buys with, and release shares in two or more parts with the last an hour or more after the buy (`meetsOpeningRules`). Shoal fixes those terms when the round opens and holds every purchase and the buy to them. The rules count wallets, not people; [THREAT_MODEL.md](../THREAT_MODEL.md#an-insider-launch) says what that leaves.
- Before that round buys, the Core refuses every other buyer: a wallet, a bot, the opener's own wallet, a round on Shoal opened by anyone else, and any other round of the opener's own. An opener cannot buy ahead of the announced round through a second, smaller one.
- The module has no key and keeps one thing, the number of the opening round. While Shoal makes a buy it says which round is buying (`buying()`); the module lets the buy through if that is the named round, and `opened()` says whether that round has bought.
- If the named round fails, no other round takes its place: the token opens when the sealed time runs out.
- If the round never buys, or none is named, the token opens by itself when the sealed time runs out (at most 14 days), so a launch cannot stay shut.
- While sealed, sells are refused too. Nothing has been sold yet, so a sell could only come from tokens that reached a wallet some other way, ahead of the round.
- The module works with one Shoal contract, fixed in its code and the same for every token that uses it. A creator cannot point a launch at a look-alike contract that lets a chosen wallet in first, and anyone can tell a sealed launch by its module alone.
- If Shoal cannot be read, the trade fails: an unreadable answer never opens a launch. The seal still ends by time, because Shoal is not asked once it has.

This removes the first-block race from a launch: there is no first buyer to be, and who holds what afterwards is not readable from who paid.

What a reviewer at OpenFour would check before registering it, claim by claim with the test for each, is in [`docs/OPENFOUR_REVIEW.md`](OPENFOUR_REVIEW.md).

The module's tag is `module.trade.shoal_sealed_opening_v3`.

On BNB Chain testnet the module is registered on a developer-owned OpenFour Registry, with a preset that is OpenFour's bonding preset with this one slot changed, and a token, REEF, was launched with it. Before naming the opening round the opener asked the module to name a small round that a few wallets could fill, and the module refused. The opening round, round 17, meets the rules: it buys only with 16 wallets or more, a wallet may take 3 tickets where the round needs 30, and each share is paid in three parts over 40 minutes, the first half an hour after the buy. It was run as a launch would run it: invited wallets only, eight of them invited privately, and a price limit set for a full round. A stranger's round and the opener's own second round for the token were both refused the first buy. The addresses, every transaction and what an observer made of it are in [TESTNET.md](TESTNET.md#round-17-the-sealed-launch). An earlier token, TIDE, was launched with the module as it was before the rules (`..._v2`); its round 5 would not pass the rule of a tenth, and the same page says so. `npm run launch` repeats the whole thing against the real Core and checks each claim above. Against the official Registry and Core the same is tested on a copy of BNB Chain (`contracts/test/SealedFork.t.sol`). On BNB Chain itself modules are registered by OpenFour after its review, which is the next milestone.
