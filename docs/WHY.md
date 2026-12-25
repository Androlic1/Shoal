# Why: the problem, measured

Buying a memecoin on a bonding curve is public twice over.

Before the buy, a pending order tells everyone that a wallet is about to buy and how much. On a curve, whoever gets in front pays less and the buyer pays more. After the buy, the chain shows which wallet holds what, for good. A holder who is known for one wallet is known for every token in it: people copy the wallet, trade against it, or come asking.

## Measured on BNB Chain

We counted it on Four.meme's own launch contract over 72 hours (20 to 23 December 2026, 8,822 launches and 28,690 buys; `scripts/measure.ts`, summary in [`docs/measure-72h.json`](measure-72h.json)).

- **The creator is first, and in the open.** In 66.5% of launches the creator buys in the very transaction that creates the token.
- **Most launches draw nobody else.** Only 709 of the 8,822 (8%) had a buyer other than the creator in their first hour. Where there was one, 17% of the time it came in the creation block itself, 41% within ten blocks (about 4.5 seconds) and 76% within a minute; the median wait was about 9 seconds.
- **The early buyers are the same wallets again and again.** 417 addresses made all 1,280 buys that landed within ten blocks of a launch. 59 of them were early in five or more launches, and between them they were in 70% of the launches that had an early buyer; three addresses alone were in 40%. Nine of the ten busiest are plain wallets, not contracts.
- **The record names the buyer.** In a sample of 300 early buys, the address credited with the tokens was the wallet that sent the transaction in 84%.

So the first seconds of a wanted launch belong to a small set of wallets that anyone can list from the chain, and every buyer who follows is listed the same way. That is the record Shoal takes the holder out of.

What this does not show: it is one 72-hour window on one contract; buyers are counted by address, so one person with several wallets counts several times and "other than the creator" may still be the creator's second wallet; most launches get no follow-on buying at all; and a first 24-hour count looked faster (a median of 2.3 seconds) than the three days did, so the speed varies from day to day. Launches through other contracts are not in it.

The people this is for: someone who wants to buy into a launch without announcing a position; a group that wants to buy together without racing each other; a community that wants to let holders in without asking them which wallet is theirs.

## What it is worth to Four.meme and BNB Chain

- **It answers what the chain shows today.** In 72 hours of launches, the outside buyers who arrive in the first seconds are the same few wallets: 59 addresses were early in 70% of the launches that had an early buyer. A creator who opens with a sealed round takes that race away for their launch, and the first holders are the people who backed it, each at the same price.
- **It brings buyers who now stay out.** A wallet that is watched, copied or simply known cannot buy early without telling everyone. With a round it can back a launch and hold the token at an address nobody connects to it.
- **Nothing in OpenFour changes.** A round buys through OpenFour's Core like any buyer, so every fee and tax a preset sets is paid as usual; a whole round ran with a live token of each of the nine presets trading on mainnet, tax tokens and other quote assets included. The token stays the token: no wrapper, no second market.
- **One module for creators.** SealedOpening is an ordinary OpenFour trade module. A preset that uses it gets a launch whose first buy is the pooled round, and behaves like any other token afterwards.
- **Privacy that can be opened.** A holder can open exactly one ticket to an auditor or an exchange, and a round's books can be checked by anyone. That is the kind of privacy a public launch platform can stand behind.
