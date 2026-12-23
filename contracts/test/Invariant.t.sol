// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Shoal} from "../src/Shoal.sol";
import {IOpenFourRegistry} from "../src/interfaces/IOpenFour.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {MockCore, MockRegistry, MockToken, MockVerifier} from "./mocks/Mocks.sol";

/// Makes the calls a crowd of strangers could make, in any order: opens
/// rounds of every kind, buys tickets, moves time, moves the price, runs
/// buys, claims, takes refunds, and throws stray coin and tokens at the
/// contract. Proofs are stood in for, so each ticket is spent at most once
/// here by count; the real proofs are checked in Proofs.t.sol.
contract Crowd is Test {
    Shoal public immutable shoal;
    MockCore public immutable core;
    MockToken public immutable token;
    MockToken public immutable usd;

    address[5] public actors;
    uint256 public rounds;
    mapping(uint256 => uint256) public spends; // round => tickets spent through this crowd
    uint256 private _commitment = 1_000;
    uint256 private _nullifier = 1;
    uint256 private _recipient = 0x100000;

    uint256 public buys;
    uint256 public claims;
    uint256 public refunds;
    uint256 public failedRounds;
    uint256 public boughtRounds;
    uint256 public cheats;
    mapping(address => bool) public openerBought; // whose rounds have bought

    // What this crowd knows for itself, to hold against what the contract says.
    mapping(uint256 => mapping(address => bool)) private _took;
    mapping(uint256 => uint256) public distinct; // round => different wallets that took tickets
    uint256 public strayCoin;
    uint256 public strayTokens;
    uint256 public strayUsd;
    uint256 private _lastRound; // a round with a spent ticket, and that ticket's nullifier
    uint256 private _lastNullifier;

    constructor(Shoal shoal_, MockCore core_) {
        shoal = shoal_;
        core = core_;
        token = core_.token();
        usd = new MockToken();
        for (uint256 i; i < actors.length; ++i) {
            address a = address(uint160(0xA11CE000 + i));
            actors[i] = a;
            vm.deal(a, 10_000 ether);
            usd.mint(a, 1_000_000 ether);
            vm.prank(a);
            usd.approve(address(shoal), type(uint256).max);
        }
        vm.deal(address(this), 10_000 ether);
    }

    /// A round in the wanted state if there is one, starting the search at a random round.
    function _pick(uint256 seed, Shoal.State want) private view returns (uint256) {
        for (uint256 i; i < rounds; ++i) {
            uint256 id = 1 + ((seed % rounds + i) % rounds);
            if (
                shoal.stateOf(id) == want
                    && (want == Shoal.State.Open || want == Shoal.State.Ready || spends[id] < shoal.roundOf(id).tickets)
            ) {
                return id;
            }
        }
        return 0;
    }

    function _proof(uint256 id, uint256 message) private returns (Shoal.Proof memory p) {
        (uint256 root, uint256 depth,) = shoal.treeOf(id);
        p.merkleTreeDepth = depth;
        p.merkleTreeRoot = root;
        p.nullifier = _nullifier++;
        p.message = message;
        p.scope = shoal.spendScope(id);
    }

    function open(uint256 seed, bool quoted) external {
        if (rounds >= 6) return;
        core.setQuote(quoted ? address(usd) : core.wrappedNative());
        uint32 minT = uint32(2 + (seed % 5));
        uint32 maxT = minT + uint32((seed >> 8) % 30);
        uint32 perWallet = uint32((seed >> 16) % 6);
        uint32 minWallets = uint32((seed >> 24) % 5);
        // A floor needs a cap that fewer wallets cannot fill; where the draw has none, no floor.
        if (minWallets != 0 && (perWallet == 0 || uint256(perWallet) * (minWallets - 1) >= maxT)) minWallets = 0;
        address runner = (seed >> 70) % 3 == 0 ? actors[(seed >> 72) % actors.length] : address(0);
        uint256 size = 0.001 ether * (1 + ((seed >> 32) % 20));
        uint64 end = uint64(block.timestamp + 10 minutes + ((seed >> 40) % 30 minutes));
        vm.prank(actors[seed % actors.length]);
        // Mostly a price limit the market meets; now and then one it may not.
        uint256 minOut = (seed >> 60) % 4 == 0 ? (size * 1e18) / 1e12 : 1;
        shoal.createRound(address(token), size, minOut, minT, maxT, end, end + 1 hours, perWallet, minWallets, runner);
        rounds += 1;
    }

    /// One to three wallets take tickets in a round that is open.
    function buy(uint256 roundSeed, uint256 actorSeed, uint256 n) external {
        uint256 id = _pick(roundSeed, Shoal.State.Open);
        if (id == 0) return;
        Shoal.Round memory r = shoal.roundOf(id);
        uint256 wallets = 1 + ((n >> 8) % 3);
        n = 1 + (n % 4);
        for (uint256 w; w < wallets; ++w) {
            uint256[] memory c = new uint256[](n);
            for (uint256 i; i < n; ++i) {
                c[i] = _commitment++;
            }
            address who = actors[(actorSeed % actors.length + w) % actors.length];
            vm.prank(who);
            try shoal.buyTickets{value: r.quote == address(0) ? n * r.ticketSize : 0}(id, c) {
                buys += 1;
                if (!_took[id][who]) {
                    _took[id][who] = true;
                    distinct[id] += 1;
                }
            } catch {}
        }
    }

    function pass(uint256 time) external {
        vm.warp(block.timestamp + (time % 6 minutes));
    }

    function market(uint256 price, uint256 stock) external {
        core.setPrice(5e11 + (price % 3e12));
        // Sometimes there is little left to buy, so a buy leaves coin unspent.
        core.setStock(stock % 3 == 0 ? (stock % 500_000e18) : type(uint256).max);
    }

    function run(uint256 roundSeed, uint256 actorSeed) external {
        uint256 id = _pick(roundSeed, Shoal.State.Ready);
        if (id == 0) return;
        Shoal.Round memory r = shoal.roundOf(id);
        core.setQuote(r.quote == address(0) ? core.wrappedNative() : r.quote);
        // Anyone may try; while a runner has the round to itself, the others are refused.
        address who = actors[actorSeed % actors.length];
        bool runnersTime = r.runner != address(0) && block.timestamp < r.commitEnd + shoal.RUNNER_TIME();
        vm.prank(who);
        try shoal.execute(id) {
            require(!runnersTime || who == r.runner, "a stranger made the buy in the runner's time");
            openerBought[r.creator] = true;
            boughtRounds += 1;
        } catch {}
    }

    function claim(uint256 roundSeed, bool relayed, uint256 feeSeed, uint256 gift) external {
        uint256 id = _pick(roundSeed, Shoal.State.Bought);
        if (id == 0) return;
        Shoal.Round memory r = shoal.roundOf(id);
        address to = address(uint160(_recipient++));
        address rel = relayed ? actors[feeSeed % actors.length] : address(0);
        uint256 fee = relayed ? feeSeed % (r.tokensPerTicket / 10 + 1) : 0;
        gift = gift % 3 == 0 ? gift % 0.001 ether : 0;
        Shoal.Proof memory p = _proof(id, shoal.messageFor(1, to, rel, fee, gift));
        spends[id] += 1;
        claims += 1;
        _lastRound = id;
        _lastNullifier = p.nullifier;
        // A ticket of a bought round can always be claimed: a failure here fails the run.
        shoal.claim{value: gift}(id, p, to, rel, fee, gift);
    }

    function refund(uint256 roundSeed, bool relayed, uint256 feeSeed) external {
        uint256 id = _pick(roundSeed, Shoal.State.Failed);
        if (id == 0) return;
        Shoal.Round memory r = shoal.roundOf(id);
        address to = address(uint160(_recipient++));
        address rel = relayed ? actors[feeSeed % actors.length] : address(0);
        uint256 fee = relayed ? feeSeed % (r.ticketSize / 10 + 1) : 0;
        Shoal.Proof memory p = _proof(id, shoal.messageFor(2, to, rel, fee, 0));
        spends[id] += 1;
        refunds += 1;
        _lastRound = id;
        _lastNullifier = p.nullifier;
        // A ticket of a failed round can always be paid back.
        shoal.refund(id, p, to, rel, fee);
    }

    /// Coin and tokens nobody asked for.
    function stray(uint256 amount, uint8 kind) external {
        amount = amount % 1 ether;
        if (kind % 3 == 0) {
            (bool ok,) = address(shoal).call{value: amount}("");
            if (ok) strayCoin += amount;
        } else if (kind % 3 == 1) {
            deal(address(token), address(shoal), token.balanceOf(address(shoal)) + amount + 1);
            strayTokens += amount + 1;
        } else {
            usd.mint(address(shoal), amount + 1);
            strayUsd += amount + 1;
        }
    }

    /// Things that must never work: a ticket spent twice, a proof made for
    /// another round, a relayer fee over the cap. Any of them going through
    /// fails the run.
    function cheat(uint256 roundSeed, uint256 kind) external {
        cheats += 1;
        address to = address(uint160(_recipient++));
        if (kind % 3 == 0) {
            if (_lastRound == 0) return;
            uint256 id = _lastRound;
            bool bought = shoal.stateOf(id) == Shoal.State.Bought;
            Shoal.Proof memory p = _proof(id, shoal.messageFor(bought ? 1 : 2, to, address(0), 0, 0));
            p.nullifier = _lastNullifier;
            if (bought) {
                try shoal.claim(id, p, to, address(0), 0, 0) {
                    revert("a ticket was claimed twice");
                } catch {}
            } else {
                try shoal.refund(id, p, to, address(0), 0) {
                    revert("a ticket was paid back twice");
                } catch {}
            }
        } else if (kind % 3 == 1) {
            uint256 id = _pick(roundSeed, Shoal.State.Bought);
            if (id == 0 || rounds < 2) return;
            Shoal.Proof memory p = _proof(id, shoal.messageFor(1, to, address(0), 0, 0));
            p.scope = shoal.spendScope(id == 1 ? 2 : id - 1);
            try shoal.claim(id, p, to, address(0), 0, 0) {
                revert("a proof for another round was taken");
            } catch {}
        } else {
            uint256 id = _pick(roundSeed, Shoal.State.Bought);
            if (id == 0) return;
            address rel = actors[roundSeed % actors.length];
            uint256 fee = shoal.roundOf(id).tokensPerTicket / 10 + 1;
            Shoal.Proof memory p = _proof(id, shoal.messageFor(1, to, rel, fee, 0));
            try shoal.claim(id, p, to, rel, fee, 0) {
                revert("a relayer took more than the cap");
            } catch {}
        }
    }

    /// Everything still owed is taken out, to show nothing is stuck.
    function drain() external {
        vm.warp(block.timestamp + 40 days);
        for (uint256 id = 1; id <= rounds; ++id) {
            Shoal.Round memory r = shoal.roundOf(id);
            Shoal.State s = shoal.stateOf(id);
            if (s == Shoal.State.Failed) failedRounds += 1;
            while (spends[id] < r.tickets) {
                address to = address(uint160(_recipient++));
                spends[id] += 1;
                if (s == Shoal.State.Bought) {
                    shoal.claim(id, _proof(id, shoal.messageFor(1, to, address(0), 0, 0)), to, address(0), 0, 0);
                } else {
                    shoal.refund(id, _proof(id, shoal.messageFor(2, to, address(0), 0, 0)), to, address(0), 0);
                }
            }
        }
    }
}

/// What must hold after every call, whatever the order of calls.
contract ShoalInvariantTest is Test {
    Shoal shoal;
    MockCore core;
    MockToken token;
    MockToken usd;
    Crowd crowd;

    function setUp() public {
        vm.warp(1_800_000_000);
        core = new MockCore();
        token = core.token();
        shoal = new Shoal(
            IOpenFourRegistry(address(new MockRegistry(address(core)))), ISemaphoreVerifier(address(new MockVerifier()))
        );
        crowd = new Crowd(shoal, core);
        usd = crowd.usd();
        targetContract(address(crowd));
        bytes4[] memory calls = new bytes4[](9);
        calls[0] = Crowd.open.selector;
        calls[1] = Crowd.buy.selector;
        calls[2] = Crowd.pass.selector;
        calls[3] = Crowd.market.selector;
        calls[4] = Crowd.run.selector;
        calls[5] = Crowd.claim.selector;
        calls[6] = Crowd.refund.selector;
        calls[7] = Crowd.stray.selector;
        calls[8] = Crowd.cheat.selector;
        targetSelector(FuzzSelector(address(crowd), calls));
    }

    /// What the contract owes its unspent tickets, in coin, in the quote asset and in the token.
    function _owed() internal view returns (uint256 coin, uint256 quote, uint256 tokens) {
        uint256 n = shoal.roundCount();
        for (uint256 id = 1; id <= n; ++id) {
            Shoal.Round memory r = shoal.roundOf(id);
            uint256 left = r.tickets - r.spent;
            uint256 each = r.bought ? r.backPerTicket : r.ticketSize;
            if (r.quote == address(0)) coin += left * each;
            else quote += left * each;
            if (r.bought) tokens += left * r.tokensPerTicket;
        }
    }

    function invariant_the_contract_holds_what_it_owes() public view {
        (uint256 coin, uint256 quote, uint256 tokens) = _owed();
        // Coin and tokens nobody asked for are set aside, so that they cannot cover a shortfall.
        assertGe(address(shoal).balance, coin + crowd.strayCoin(), "coin");
        assertGe(usd.balanceOf(address(shoal)), quote + crowd.strayUsd(), "quote asset");
        assertGe(token.balanceOf(address(shoal)), tokens + crowd.strayTokens(), "tokens");
    }

    function invariant_counts_stay_within_their_rules() public view {
        uint256 n = shoal.roundCount();
        assertEq(shoal.buying(), 0);
        // A launch is marked open for exactly those whose own rounds have bought, whoever made the buy.
        for (uint256 i; i < 5; ++i) {
            address a = crowd.actors(i);
            assertEq(shoal.opened(address(token), a), crowd.openerBought(a), "opened for the opener only");
        }
        for (uint256 id = 1; id <= n; ++id) {
            Shoal.Round memory r = shoal.roundOf(id);
            (,, uint256 size) = shoal.treeOf(id);
            assertEq(size, uint256(r.tickets) + 1, "one leaf per ticket and the empty first leaf");
            assertLe(r.tickets, r.maxTickets);
            assertLe(r.spent, r.tickets);
            assertEq(r.wallets, crowd.distinct(id), "wallets counted against wallets seen");
            assertEq(r.spent, crowd.spends(id));
            if (r.bought) {
                assertGe(r.tickets, r.minTickets, "bought with too few tickets");
                assertGe(r.wallets, r.minWallets, "bought with too few wallets");
                assertGe(r.tokensPerTicket, r.minTokensPerTicket, "bought under the price limit");
                assertLe(r.backPerTicket, r.ticketSize + 1 ether, "leftover");
            }
            if (r.maxPerWallet != 0) {
                for (uint256 i; i < 5; ++i) {
                    assertLe(shoal.boughtBy(id, crowd.actors(i)), r.maxPerWallet, "wallet limit");
                }
            }
        }
    }

    /// At the end of every run each remaining ticket is claimed or paid back, and nothing is owed.
    function afterInvariant() public {
        crowd.drain();
        (uint256 coin, uint256 quote, uint256 tokens) = _owed();
        assertEq(coin + quote + tokens, 0, "something is still owed");
        uint256 n = shoal.roundCount();
        for (uint256 id = 1; id <= n; ++id) {
            Shoal.Round memory r = shoal.roundOf(id);
            assertEq(r.spent, r.tickets, "a ticket could not be spent");
        }
        if (vm.envOr("SHOW_CROWD", false)) {
            emit log_named_uint("rounds", n);
            emit log_named_uint("ticket purchases", crowd.buys());
            emit log_named_uint("claims before the end", crowd.claims());
            emit log_named_uint("refunds before the end", crowd.refunds());
            emit log_named_uint("bought rounds", crowd.boughtRounds());
            emit log_named_uint("failed rounds", crowd.failedRounds());
        }
    }
}
