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
/// contract. Proofs are stood in for, so each ticket is claimed at most once
/// here by count; the real proofs are checked in Proofs.t.sol. A refund needs
/// no proof: it is held against what this crowd saw each wallet pay.
contract Crowd is Test {
    Shoal public immutable shoal;
    MockCore public immutable core;
    MockToken public immutable token;
    MockToken public immutable usd;

    address[5] public actors;
    uint256 public rounds;
    mapping(uint256 => uint256) public spends; // round => claims and tickets paid back through this crowd
    mapping(uint256 => mapping(uint256 => uint256)) public partSpends; // round => part => claims of that part
    mapping(uint256 => mapping(address => bool)) public cameInvited; // round => wallet => it used a private invitation
    mapping(uint256 => uint256) public given; // round => private invitations given out
    mapping(uint256 => mapping(uint256 => address)) public usedBy; // round => invitation => the wallet that used it
    uint256 public invitedBuys; // purchases made with a private invitation
    uint256 public secondHand; // invitations refused because another wallet had used them
    uint256 public lateParts; // claims of a part refused before its time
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
    mapping(uint256 => mapping(address => uint256)) public paidFor;
    mapping(uint256 => bool) public hasList; // round => it was opened for invited wallets only
    mapping(uint256 => mapping(address => bool)) public listed; // round => wallet => this crowd saw it invited
    uint256 public turnedAway; // purchases refused for want of an invitation
    uint256 public earlyClaims; // claims refused because the round's delay had not passed // round => wallet => tickets it paid for, not yet paid back
    uint256 public strayCoin;
    uint256 public strayTokens;
    uint256 public strayUsd;
    uint256 private _lastRound; // a round with a claimed ticket, and that ticket's nullifier
    uint256 private _lastNullifier;
    uint8 private _lastPart;
    uint256 private _lastRefunded; // a round that paid a wallet back, and that wallet
    address private _lastPayer;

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
                    && (want == Shoal.State.Open || want == Shoal.State.Ready || spends[id] < _toSpend(id, want))
            ) {
                return id;
            }
        }
        return 0;
    }

    /// How many claims or paid-back tickets empty a round: every part of every ticket once it has bought.
    function _toSpend(uint256 id, Shoal.State s) private view returns (uint256) {
        Shoal.Round memory r = shoal.roundOf(id);
        return s == Shoal.State.Bought ? uint256(r.tickets) * r.parts : r.tickets;
    }

    function _proof(uint256 id, uint8 part, uint256 message) private returns (Shoal.Proof memory p) {
        (uint256 root, uint256 depth,) = shoal.treeOf(id);
        p.merkleTreeDepth = depth;
        p.merkleTreeRoot = root;
        p.nullifier = _nullifier++;
        p.message = message;
        p.scope = shoal.spendScope(id, part);
    }

    /// The proof of the round's private invitation number `which`, for a purchase by `who`.
    function _invitation(uint256 id, uint256 which, address who, uint256[] memory c)
        private
        view
        returns (Shoal.Proof memory p)
    {
        (uint256 root, uint256 depth,) = shoal.invitationTreeOf(id);
        p.merkleTreeDepth = depth;
        p.merkleTreeRoot = root;
        p.nullifier = 7_000_000 + id * 1_000 + which;
        p.message = shoal.invitationMessage(who, c);
        p.scope = shoal.invitationScope(id);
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
        // One round in three is for invited wallets only: some of the five, never fewer than its floor needs.
        address[] memory list = new address[](0);
        if ((seed >> 80) % 3 == 0) {
            uint256 n = 1 + ((seed >> 82) % actors.length);
            if (n < minWallets) n = minWallets;
            list = new address[](n);
            for (uint256 i; i < n; ++i) {
                list[i] = actors[((seed >> 90) % actors.length + i) % actors.length];
            }
        }
        // One round in three has private invitations, with or without a list of wallets beside them.
        uint256[] memory codes = new uint256[](0);
        if ((seed >> 110) % 3 == 0) {
            uint256 n = 1 + ((seed >> 112) % 6);
            if (n + list.length < minWallets) n = minWallets;
            codes = new uint256[](n);
            for (uint256 i; i < n; ++i) {
                codes[i] = _commitment++;
            }
        }
        // One round in two keeps its shares back for a while after the buy.
        uint32 delay = [uint32(0), 0, 3 minutes, 20 minutes, 2 days, 30 days][(seed >> 100) % 6];
        // One round in two releases a share in parts.
        uint8 parts = (seed >> 120) % 2 == 0 ? 1 : uint8(2 + ((seed >> 121) % 7));
        uint32 interval = parts == 1 ? 0 : [uint32(1), 4 minutes, 1 hours, 9 days][(seed >> 126) % 4];
        vm.prank(actors[seed % actors.length]);
        // Mostly a price limit the market meets; now and then one it may not.
        uint256 minOut = (seed >> 60) % 4 == 0 ? (size * 1e18) / 1e12 : 1;
        shoal.createRound(
            Shoal.Terms(
                address(token),
                size,
                minOut,
                minT,
                maxT,
                end,
                end + 1 hours,
                perWallet,
                minWallets,
                runner,
                delay,
                parts,
                interval
            ),
            list,
            codes
        );
        given[rounds + 1] = codes.length;
        for (uint256 i; i < list.length; ++i) {
            listed[rounds + 1][list[i]] = true;
        }
        hasList[rounds + 1] = list.length != 0 || codes.length != 0;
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
                require(!hasList[id] || listed[id][who], "a wallet that was not invited bought tickets");
                buys += 1;
                paidFor[id][who] += n;
                if (!_took[id][who]) {
                    _took[id][who] = true;
                    distinct[id] += 1;
                }
            } catch (bytes memory why) {
                if (bytes4(why) == Shoal.NotInvited.selector) {
                    require(hasList[id] && !listed[id][who], "an invited wallet was turned away");
                    turnedAway += 1;
                }
            }
        }
    }

    /// A wallet takes tickets with one of the round's private invitations. The
    /// first wallet to use an invitation is the only one that may use it again.
    function buyInvited(uint256 roundSeed, uint256 actorSeed, uint256 which, uint256 n) external {
        uint256 id = _pick(roundSeed, Shoal.State.Open);
        if (id == 0) return;
        Shoal.Round memory r = shoal.roundOf(id);
        n = 1 + (n % 4);
        uint256[] memory c = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            c[i] = _commitment++;
        }
        address who = actors[actorSeed % actors.length];
        which = given[id] == 0 ? 0 : which % given[id];
        Shoal.Proof memory p = _invitation(id, which, who, c);
        vm.prank(who);
        try shoal.buyTicketsInvited{value: r.quote == address(0) ? n * r.ticketSize : 0}(id, c, p) {
            require(given[id] != 0, "a round without private invitations took one");
            require(usedBy[id][which] == address(0) || usedBy[id][which] == who, "an invitation served two wallets");
            usedBy[id][which] = who;
            cameInvited[id][who] = true;
            invitedBuys += 1;
            buys += 1;
            paidFor[id][who] += n;
            if (!_took[id][who]) {
                _took[id][who] = true;
                distinct[id] += 1;
            }
        } catch (bytes memory why) {
            if (bytes4(why) == Shoal.InvitationAlreadyUsed.selector) {
                require(
                    usedBy[id][which] != address(0) && usedBy[id][which] != who,
                    "an invitation was refused to its own wallet"
                );
                secondHand += 1;
            } else if (bytes4(why) == Shoal.NotInvited.selector) {
                require(given[id] == 0, "a private invitation was turned away");
            }
        }
    }

    /// The opener of a round with a list gives out one more private invitation while tickets are sold.
    function invitePrivately(uint256 roundSeed) external {
        uint256 id = _pick(roundSeed, Shoal.State.Open);
        if (id == 0 || !hasList[id]) return;
        uint256[] memory more = new uint256[](1);
        more[0] = _commitment++;
        vm.prank(shoal.roundOf(id).creator);
        shoal.invitePrivately(id, more);
        given[id] += 1;
    }

    /// The opener of a round with a list adds a wallet to it while tickets are sold.
    function invite(uint256 roundSeed, uint256 actorSeed) external {
        uint256 id = _pick(roundSeed, Shoal.State.Open);
        if (id == 0 || !hasList[id]) return;
        address[] memory more = new address[](1);
        more[0] = actors[actorSeed % actors.length];
        uint256 before = shoal.invitedCount(id);
        vm.prank(shoal.roundOf(id).creator);
        shoal.invite(id, more);
        require(shoal.invitedCount(id) == before + (listed[id][more[0]] ? 0 : 1), "the list was miscounted");
        listed[id][more[0]] = true;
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
        // A part that tickets have yet to claim, starting the search at a random one.
        uint8 part = uint8((feeSeed >> 16) % r.parts);
        while (partSpends[id][part] >= r.tickets) {
            part = (part + 1) % r.parts;
        }
        (uint256 share, uint256 back) = shoal.partShare(id, part);
        uint256 fee = relayed ? feeSeed % (share / 10 + 1) : 0;
        gift = gift % 3 == 0 ? gift % 0.001 ether : 0;
        Shoal.Proof memory p = _proof(id, part, shoal.messageFor(1, to, rel, fee, gift));
        if (block.timestamp < uint256(r.boughtAt) + r.claimDelay + uint256(part) * r.partInterval) {
            // The part's time has not come: nothing is paid, to anyone.
            try shoal.claim{value: gift}(id, part, p, to, rel, fee, gift) {
                revert("a part was claimed before its time");
            } catch {}
            if (block.timestamp < uint256(r.boughtAt) + r.claimDelay) earlyClaims += 1;
            else lateParts += 1;
            return;
        }
        spends[id] += 1;
        partSpends[id][part] += 1;
        claims += 1;
        _lastRound = id;
        _lastPart = part;
        _lastNullifier = p.nullifier;
        // A part that is due can always be claimed: a failure here fails the run.
        shoal.claim{value: gift}(id, part, p, to, rel, fee, gift);
        require(token.balanceOf(to) == share - fee, "a part paid other than its share");
        require(
            _held(r, to) == back + (r.quote == address(0) ? gift : 0),
            "a part paid back other than its share of what was left"
        );
    }

    /// What `who` holds of what a round's tickets are paid in.
    function _held(Shoal.Round memory r, address who) private view returns (uint256) {
        return r.quote == address(0) ? who.balance : MockToken(r.quote).balanceOf(who);
    }

    /// Pays `payer` back and checks that it got exactly what it paid for, and
    /// that the wallet that sent the call got nothing.
    function _refund(uint256 id, Shoal.Round memory r, address payer, address sender) private {
        uint256 tickets = paidFor[id][payer];
        require(shoal.boughtBy(id, payer) == tickets, "the contract counts other tickets than the wallet paid for");
        uint256 before = _held(r, payer);
        uint256 senderBefore = _held(r, sender);
        spends[id] += tickets;
        paidFor[id][payer] = 0;
        // A wallet of a failed round can always be paid back: a failure here fails the run.
        vm.prank(sender);
        shoal.refund(id, payer);
        require(_held(r, payer) == before + tickets * r.ticketSize, "a refund did not pay what the wallet paid");
        require(sender == payer || _held(r, sender) == senderBefore, "a refund paid the wallet that sent it");
        require(shoal.boughtBy(id, payer) == 0, "a refunded wallet still has tickets");
    }

    /// Any wallet, or a stranger, sends the refund of a wallet that paid into a failed round.
    function refund(uint256 roundSeed, uint256 payerSeed, uint256 senderSeed) external {
        uint256 id = _pick(roundSeed, Shoal.State.Failed);
        if (id == 0) return;
        Shoal.Round memory r = shoal.roundOf(id);
        address payer;
        for (uint256 i; i < actors.length; ++i) {
            address a = actors[(payerSeed % actors.length + i) % actors.length];
            if (paidFor[id][a] != 0) {
                payer = a;
                break;
            }
        }
        if (payer == address(0)) return;
        address sender = senderSeed % 3 == 0 ? address(uint160(_recipient++)) : actors[senderSeed % actors.length];
        _refund(id, r, payer, sender);
        refunds += 1;
        _lastRefunded = id;
        _lastPayer = payer;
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

    /// Things that must never work: a ticket claimed twice, a proof made for
    /// another round, a relayer fee over the cap, a wallet paid back twice, a
    /// refund for a wallet that paid nothing, a refund from a round that has
    /// not failed, an invitation from anyone but the opener, a list put on a
    /// round opened to all, a part the round does not have, a proof made for
    /// one part used for another, an invitation proof made for another wallet.
    /// Any of them going through fails the run.
    function cheat(uint256 roundSeed, uint256 kind) external {
        cheats += 1;
        address to = address(uint160(_recipient++));
        if (kind % 10 == 7) {
            uint256 id = _pick(roundSeed, Shoal.State.Bought);
            if (id == 0) return;
            uint8 parts = shoal.roundOf(id).parts;
            Shoal.Proof memory p = _proof(id, parts, shoal.messageFor(1, to, address(0), 0, 0));
            try shoal.claim(id, parts, p, to, address(0), 0, 0) {
                revert("a part the round does not have was paid");
            } catch {}
        } else if (kind % 10 == 8) {
            uint256 id = _pick(roundSeed, Shoal.State.Bought);
            if (id == 0) return;
            uint8 parts = shoal.roundOf(id).parts;
            if (parts == 1) return;
            uint8 part = uint8(kind % parts);
            Shoal.Proof memory p = _proof(id, part, shoal.messageFor(1, to, address(0), 0, 0));
            try shoal.claim(id, (part + 1) % parts, p, to, address(0), 0, 0) {
                revert("a proof for one part was taken for another");
            } catch {}
        } else if (kind % 10 == 9) {
            uint256 id = _pick(roundSeed, Shoal.State.Open);
            if (id == 0 || given[id] == 0) return;
            uint256[] memory c = new uint256[](1);
            c[0] = _commitment++;
            Shoal.Round memory r = shoal.roundOf(id);
            // A proof that names one wallet, sent by another.
            Shoal.Proof memory p = _invitation(id, kind % given[id], actors[0], c);
            vm.deal(to, 1 ether);
            vm.prank(to);
            try shoal.buyTicketsInvited{value: r.quote == address(0) ? r.ticketSize : 0}(id, c, p) {
                revert("an invitation proof made for one wallet was used by another");
            } catch {}
        } else if (kind % 10 == 0) {
            if (_lastRound == 0) return;
            uint256 id = _lastRound;
            Shoal.Proof memory p = _proof(id, _lastPart, shoal.messageFor(1, to, address(0), 0, 0));
            p.nullifier = _lastNullifier;
            try shoal.claim(id, _lastPart, p, to, address(0), 0, 0) {
                revert("a ticket was claimed twice");
            } catch {}
        } else if (kind % 10 == 1) {
            uint256 id = _pick(roundSeed, Shoal.State.Bought);
            if (id == 0 || rounds < 2) return;
            Shoal.Proof memory p = _proof(id, 0, shoal.messageFor(1, to, address(0), 0, 0));
            p.scope = shoal.spendScope(id == 1 ? 2 : id - 1, 0);
            try shoal.claim(id, 0, p, to, address(0), 0, 0) {
                revert("a proof for another round was taken");
            } catch {}
        } else if (kind % 10 == 2) {
            uint256 id = _pick(roundSeed, Shoal.State.Bought);
            if (id == 0) return;
            address rel = actors[roundSeed % actors.length];
            Shoal.Round memory r = shoal.roundOf(id);
            uint8 part = uint8(kind % r.parts);
            (uint256 share,) = shoal.partShare(id, part);
            uint256 fee = share / 10 + 1;
            if (block.timestamp < uint256(r.boughtAt) + r.claimDelay + uint256(part) * r.partInterval) return;
            Shoal.Proof memory p = _proof(id, part, shoal.messageFor(1, to, rel, fee, 0));
            try shoal.claim(id, part, p, to, rel, fee, 0) {
                revert("a relayer took more than the cap");
            } catch {}
        } else if (kind % 10 == 3) {
            if (_lastRefunded == 0) return;
            vm.prank(kind % 2 == 0 ? _lastPayer : to);
            try shoal.refund(_lastRefunded, _lastPayer) {
                revert("a wallet was paid back twice");
            } catch {}
        } else if (kind % 10 == 4) {
            if (rounds == 0) return;
            // A wallet that never paid, in any round and in any state.
            try shoal.refund(1 + (roundSeed % rounds), to) {
                revert("a wallet that paid nothing was paid back");
            } catch {}
        } else if (kind % 10 == 5) {
            if (rounds == 0) return;
            uint256 id = 1 + (roundSeed % rounds);
            if (shoal.stateOf(id) == Shoal.State.Failed) return;
            try shoal.refund(id, actors[kind % actors.length]) {
                revert("a round that has not failed paid a wallet back");
            } catch {}
        } else {
            if (rounds == 0) return;
            uint256 id = 1 + (roundSeed % rounds);
            address[] memory more = new address[](1);
            more[0] = to;
            // By a stranger on any round, or by the opener on a round that has no list.
            if (hasList[id]) vm.prank(to);
            else vm.prank(shoal.roundOf(id).creator);
            try shoal.invite(id, more) {
                revert("a list was changed by a stranger, or put on a round opened to all");
            } catch {}
        }
    }

    /// Everything still owed is taken out, to show nothing is stuck.
    function drain() external {
        vm.warp(block.timestamp + 40 days + 366 days);
        for (uint256 id = 1; id <= rounds; ++id) {
            Shoal.Round memory r = shoal.roundOf(id);
            Shoal.State s = shoal.stateOf(id);
            if (s == Shoal.State.Failed) failedRounds += 1;
            if (s == Shoal.State.Bought) {
                for (uint8 part; part < r.parts; ++part) {
                    while (partSpends[id][part] < r.tickets) {
                        address to = address(uint160(_recipient++));
                        spends[id] += 1;
                        partSpends[id][part] += 1;
                        shoal.claim(
                            id, part, _proof(id, part, shoal.messageFor(1, to, address(0), 0, 0)), to, address(0), 0, 0
                        );
                    }
                }
            } else {
                for (uint256 i; i < actors.length; ++i) {
                    if (paidFor[id][actors[i]] != 0) _refund(id, r, actors[i], address(this));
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
        bytes4[] memory calls = new bytes4[](12);
        calls[10] = Crowd.buyInvited.selector;
        calls[11] = Crowd.invitePrivately.selector;
        calls[0] = Crowd.open.selector;
        calls[1] = Crowd.buy.selector;
        calls[2] = Crowd.pass.selector;
        calls[3] = Crowd.market.selector;
        calls[4] = Crowd.run.selector;
        calls[5] = Crowd.claim.selector;
        calls[6] = Crowd.refund.selector;
        calls[7] = Crowd.stray.selector;
        calls[8] = Crowd.cheat.selector;
        calls[9] = Crowd.invite.selector;
        targetSelector(FuzzSelector(address(crowd), calls));
    }

    /// What the contract owes its unspent tickets, in coin, in the quote asset and in the token.
    function _owed() internal view returns (uint256 coin, uint256 quote, uint256 tokens) {
        uint256 n = shoal.roundCount();
        for (uint256 id = 1; id <= n; ++id) {
            Shoal.Round memory r = shoal.roundOf(id);
            uint256 back;
            if (r.bought) {
                // Part by part: the tickets that have yet to claim it, times what it pays.
                for (uint8 part; part < r.parts; ++part) {
                    uint256 left = r.tickets - shoal.partSpent(id, part);
                    (uint256 t, uint256 b) = shoal.partShare(id, part);
                    tokens += left * t;
                    back += left * b;
                }
            } else {
                back = uint256(r.tickets - r.spent) * r.ticketSize;
            }
            if (r.quote == address(0)) coin += back;
            else quote += back;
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
        for (uint256 id = 1; id <= n; ++id) {
            Shoal.Round memory r = shoal.roundOf(id);
            (,, uint256 size) = shoal.treeOf(id);
            assertEq(size, uint256(r.tickets) + 1, "one leaf per ticket and the empty first leaf");
            assertLe(r.tickets, r.maxTickets);
            assertLe(r.spent, r.bought ? uint256(r.tickets) * r.parts : r.tickets);
            assertEq(r.wallets, crowd.distinct(id), "wallets counted against wallets seen");
            assertEq(r.spent, crowd.spends(id));
            if (r.bought) {
                assertGe(r.tickets, r.minTickets, "bought with too few tickets");
                assertGe(r.wallets, r.minWallets, "bought with too few wallets");
                assertGe(r.tokensPerTicket, r.minTokensPerTicket, "bought under the price limit");
                assertLe(r.backPerTicket, r.ticketSize + 1 ether, "leftover");
                // No part is claimed by more tickets than there are, and the parts of a ticket are its whole share.
                uint256 claimed;
                uint256 tokens;
                uint256 back;
                for (uint8 part; part < r.parts; ++part) {
                    assertLe(shoal.partSpent(id, part), r.tickets, "a part claimed more often than there are tickets");
                    assertEq(shoal.partSpent(id, part), crowd.partSpends(id, part), "claims of a part");
                    claimed += shoal.partSpent(id, part);
                    (uint256 t, uint256 b) = shoal.partShare(id, part);
                    tokens += t;
                    back += b;
                }
                assertEq(claimed, r.spent, "claims counted part by part");
                assertEq(tokens, r.tokensPerTicket, "the parts are the whole share");
                assertEq(back, r.backPerTicket, "the parts are all of what was left");
            }
            if (!r.bought) {
                // Until the buy is made, the tickets not yet paid back are the wallets' own counts.
                uint256 held;
                for (uint256 i; i < 5; ++i) {
                    address a = crowd.actors(i);
                    assertEq(shoal.boughtBy(id, a), crowd.paidFor(id, a), "tickets a wallet can take back");
                    held += shoal.boughtBy(id, a);
                }
                assertEq(held, uint256(r.tickets) - r.spent, "tickets paid for and not paid back");
            }
            // A round's list is what this crowd saw invited, and nobody outside it holds a ticket.
            assertEq(r.invited != 0 || r.invitations != 0, crowd.hasList(id), "a round with a list");
            assertEq(r.invitations, crowd.given(id), "private invitations counted");
            (,, uint256 codes) = shoal.invitationTreeOf(id);
            assertEq(codes, r.invitations == 0 ? 0 : uint256(r.invitations) + 1, "one leaf per invitation");
            if (crowd.hasList(id)) {
                uint256 onList;
                for (uint256 i; i < 5; ++i) {
                    address a = crowd.actors(i);
                    assertEq(shoal.isInvited(id, a), crowd.listed(id, a), "the list");
                    if (crowd.listed(id, a)) {
                        onList += 1;
                    } else if (!r.bought && !crowd.cameInvited(id, a)) {
                        assertEq(shoal.boughtBy(id, a), 0, "a ticket without an invitation");
                    }
                }
                assertEq(r.invited, onList, "invited wallets counted");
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
            assertEq(r.spent, r.bought ? uint256(r.tickets) * r.parts : r.tickets, "a ticket could not be spent");
        }
        if (vm.envOr("SHOW_CROWD", false)) {
            emit log_named_uint("rounds", n);
            emit log_named_uint("ticket purchases", crowd.buys());
            emit log_named_uint("claims before the end", crowd.claims());
            emit log_named_uint("refunds before the end", crowd.refunds());
            emit log_named_uint("bought rounds", crowd.boughtRounds());
            emit log_named_uint("failed rounds", crowd.failedRounds());
            emit log_named_uint("purchases refused for want of an invitation", crowd.turnedAway());
            emit log_named_uint("claims refused before a round's delay had passed", crowd.earlyClaims());
            emit log_named_uint("claims of a later part refused before its time", crowd.lateParts());
            emit log_named_uint("purchases with a private invitation", crowd.invitedBuys());
            emit log_named_uint("invitations refused to a second wallet", crowd.secondHand());
        }
    }
}
