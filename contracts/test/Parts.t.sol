// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Shoal} from "../src/Shoal.sol";
import {IOpenFourRegistry} from "../src/interfaces/IOpenFour.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {MockCore, MockRegistry, MockToken, MockVerifier} from "./mocks/Mocks.sol";

/// Shares released in parts: the schedule, what each part pays, and the count
/// of what has been paid. The proof verifier is a stand-in here; real proofs
/// for parts are checked in Proofs.t.sol.
contract PartsTest is Test {
    Shoal shoal;
    MockCore core;
    MockToken token;
    MockVerifier verifier;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address relayer = makeAddr("relayer");

    uint256 constant SIZE = 0.01 ether;
    uint256 nextCommitment = 1000;
    uint256 nextNullifier = 1;
    uint256 nextRecipient = 0x500000;

    function setUp() public {
        vm.warp(1_800_000_000);
        core = new MockCore();
        token = core.token();
        verifier = new MockVerifier();
        shoal = new Shoal(
            IOpenFourRegistry(address(new MockRegistry(address(core)))), ISemaphoreVerifier(address(verifier))
        );
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);
        vm.deal(relayer, 1 ether);
    }

    function _terms(uint32 delay, uint8 parts, uint32 interval) internal view returns (Shoal.Terms memory) {
        return Shoal.Terms(
            address(token),
            SIZE,
            1,
            2,
            100,
            uint64(block.timestamp + 1 hours),
            uint64(block.timestamp + 2 hours),
            0,
            0,
            address(0),
            delay,
            parts,
            interval
        );
    }

    function _create(uint32 delay, uint8 parts, uint32 interval) internal returns (uint256) {
        return shoal.createRound(_terms(delay, parts, interval), new address[](0), new uint256[](0));
    }

    function _buy(address who, uint256 id, uint256 n) internal {
        uint256[] memory c = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            c[i] = nextCommitment++;
        }
        vm.prank(who);
        shoal.buyTickets{value: n * SIZE}(id, c);
    }

    function _bought(uint256 tickets, uint32 delay, uint8 parts, uint32 interval) internal returns (uint256 id) {
        id = _create(delay, parts, interval);
        _buy(alice, id, tickets);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
    }

    function _proof(uint256 id, uint8 part, uint256 message) internal returns (Shoal.Proof memory p) {
        (uint256 root, uint256 depth,) = shoal.treeOf(id);
        p.merkleTreeDepth = depth;
        p.merkleTreeRoot = root;
        p.nullifier = nextNullifier++;
        p.message = message;
        p.scope = shoal.spendScope(id, part);
    }

    function _claim(uint256 id, uint8 part) internal returns (address to) {
        to = address(uint160(nextRecipient++));
        shoal.claim(id, part, _proof(id, part, shoal.messageFor(1, to, address(0), 0, 0)), to, address(0), 0, 0);
    }

    // ------------------------------------------------------------ the schedule

    function test_a_round_records_its_parts() public {
        uint256 id = _create(1 hours, 4, 7 days);
        Shoal.Round memory r = shoal.roundOf(id);
        assertEq(r.parts, 4);
        assertEq(r.partInterval, 7 days);
        assertEq(shoal.partOpensAt(id, 0), 0, "no time until the buy is made");
    }

    function test_the_terms_are_announced_with_the_round() public {
        Shoal.Terms memory t = _terms(1 hours, 3, 2 days);
        vm.expectEmit(true, true, true, true);
        emit Shoal.RoundCreated(1, address(token), address(this), address(0), t);
        shoal.createRound(t, new address[](0), new uint256[](0));
    }

    function test_a_round_needs_between_one_and_eight_parts() public {
        vm.expectRevert(Shoal.BadSchedule.selector);
        _create(0, 0, 0);
        vm.expectRevert(Shoal.BadSchedule.selector);
        _create(0, 9, 1 days);
        _create(0, 8, 1 days);
        _create(0, 1, 0);
    }

    function test_a_single_part_has_no_interval_and_several_need_one() public {
        vm.expectRevert(Shoal.BadSchedule.selector);
        _create(0, 1, 1 days);
        vm.expectRevert(Shoal.BadSchedule.selector);
        _create(0, 2, 0);
    }

    function test_the_whole_release_takes_no_longer_than_a_year() public {
        // Seven intervals from the first part to the eighth.
        uint32 longest = uint32(uint256(365 days) / 7);
        _create(0, 8, longest);
        vm.expectRevert(Shoal.BadSchedule.selector);
        _create(0, 8, longest + 1);
        _create(0, 2, 365 days);
        vm.expectRevert(Shoal.BadSchedule.selector);
        _create(0, 2, 365 days + 1);
    }

    function test_each_part_opens_one_interval_after_the_one_before() public {
        uint256 id = _bought(4, 2 hours, 3, 5 days);
        uint256 at = shoal.roundOf(id).boughtAt;
        assertEq(shoal.claimsOpenAt(id), at + 2 hours);
        assertEq(shoal.partOpensAt(id, 0), at + 2 hours);
        assertEq(shoal.partOpensAt(id, 1), at + 2 hours + 5 days);
        assertEq(shoal.partOpensAt(id, 2), at + 2 hours + 10 days);
        assertEq(shoal.partOpensAt(id, 3), 0, "a part the round does not have");
    }

    function test_no_part_is_paid_before_its_time() public {
        uint256 id = _bought(4, 2 hours, 3, 5 days);
        uint256 at = shoal.roundOf(id).boughtAt;
        address to = makeAddr("to");
        for (uint8 part; part < 3; ++part) {
            uint256 openAt = at + 2 hours + uint256(part) * 5 days;
            vm.warp(openAt - 1);
            Shoal.Proof memory p = _proof(id, part, shoal.messageFor(1, to, address(0), 0, 0));
            vm.expectRevert(abi.encodeWithSelector(Shoal.ClaimsNotOpen.selector, openAt));
            shoal.claim(id, part, p, to, address(0), 0, 0);
            vm.warp(openAt);
            shoal.claim(id, part, p, to, address(0), 0, 0);
        }
        assertEq(token.balanceOf(to), shoal.roundOf(id).tokensPerTicket);
    }

    function test_a_part_the_round_does_not_have_is_refused() public {
        uint256 id = _bought(4, 0, 3, 1 days);
        vm.warp(block.timestamp + 400 days);
        address to = makeAddr("to");
        Shoal.Proof memory p = _proof(id, 3, shoal.messageFor(1, to, address(0), 0, 0));
        vm.expectRevert(Shoal.NoSuchPart.selector);
        shoal.claim(id, 3, p, to, address(0), 0, 0);
        uint256 single = _bought(4, 0, 1, 0);
        p = _proof(single, 1, shoal.messageFor(1, to, address(0), 0, 0));
        vm.expectRevert(Shoal.NoSuchPart.selector);
        shoal.claim(single, 1, p, to, address(0), 0, 0);
    }

    // ------------------------------------------------------- what a part pays

    function test_the_parts_are_equal_and_the_last_takes_the_remainder() public {
        // 10,000 tokens and 3 wei more per ticket would not divide by 7; the price makes a share that does not.
        core.setPrice(999_999_999_937);
        uint256 id = _bought(5, 0, 7, 1 days);
        uint256 share = shoal.roundOf(id).tokensPerTicket;
        assertTrue(share % 7 != 0, "the share should not divide evenly");
        uint256 sum;
        for (uint8 part; part < 7; ++part) {
            (uint256 tokens,) = shoal.partShare(id, part);
            assertEq(tokens, part < 6 ? share / 7 : share - 6 * (share / 7));
            sum += tokens;
        }
        assertEq(sum, share);
        (uint256 none, uint256 noBack) = shoal.partShare(id, 7);
        assertEq(none + noBack, 0);
    }

    function testFuzz_the_parts_of_a_ticket_are_its_whole_share(uint256 price, uint8 parts, uint8 tickets) public {
        price = bound(price, 5e11, 3e12);
        parts = uint8(bound(parts, 1, 8));
        tickets = uint8(bound(tickets, 2, 30));
        core.setPrice(price);
        uint256 id = _bought(tickets, 0, parts, parts == 1 ? 0 : 1 hours);
        vm.warp(block.timestamp + 8 hours);
        Shoal.Round memory r = shoal.roundOf(id);
        address to = makeAddr("to");
        uint256 before = to.balance;
        for (uint8 part; part < parts; ++part) {
            shoal.claim(id, part, _proof(id, part, shoal.messageFor(1, to, address(0), 0, 0)), to, address(0), 0, 0);
        }
        assertEq(token.balanceOf(to), r.tokensPerTicket, "tokens");
        assertEq(to.balance - before, r.backPerTicket, "what the buy left");
    }

    function test_every_part_of_every_ticket_empties_the_round_but_for_the_dust() public {
        core.setPrice(999_999_999_937);
        core.setStock(35_000e18); // less than the pot buys, so coin is left over
        uint256 id = _bought(7, 0, 4, 1 days);
        Shoal.Round memory r = shoal.roundOf(id);
        assertGt(r.backPerTicket, 0);
        uint256 held = token.balanceOf(address(shoal));
        uint256 coin = address(shoal).balance;
        vm.warp(block.timestamp + 4 days);
        for (uint8 part; part < 4; ++part) {
            for (uint256 i; i < 7; ++i) {
                _claim(id, part);
            }
        }
        // What stays is what the division by the number of tickets left, less than one unit per ticket.
        assertEq(token.balanceOf(address(shoal)), held - 7 * r.tokensPerTicket);
        assertLt(token.balanceOf(address(shoal)), 7);
        assertEq(address(shoal).balance, coin - 7 * r.backPerTicket);
        assertLt(address(shoal).balance, 7);
        assertEq(shoal.roundOf(id).spent, 28);
    }

    function test_what_the_buy_left_comes_in_parts_too_in_the_quote_asset() public {
        MockToken usd = new MockToken();
        core.setQuote(address(usd));
        usd.mint(alice, 1_000 ether);
        vm.prank(alice);
        usd.approve(address(shoal), type(uint256).max);
        core.setStock(25_000e18);
        uint256 id = _create(0, 3, 1 days);
        uint256[] memory c = new uint256[](4);
        for (uint256 i; i < 4; ++i) {
            c[i] = nextCommitment++;
        }
        vm.prank(alice);
        shoal.buyTickets(id, c);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        Shoal.Round memory r = shoal.roundOf(id);
        assertGt(r.backPerTicket, 0);
        vm.warp(block.timestamp + 2 days);
        address to = makeAddr("to");
        uint256 gift = 0.0001 ether;
        for (uint8 part; part < 3; ++part) {
            (, uint256 back) = shoal.partShare(id, part);
            uint256 before = usd.balanceOf(to);
            Shoal.Proof memory p = _proof(id, part, shoal.messageFor(1, to, relayer, 0, gift));
            vm.prank(relayer);
            shoal.claim{value: gift}(id, part, p, to, relayer, 0, gift);
            assertEq(usd.balanceOf(to) - before, back);
        }
        assertEq(usd.balanceOf(to), r.backPerTicket);
        assertEq(to.balance, 3 * gift);
    }

    function test_the_fee_limit_is_a_tenth_of_the_part() public {
        uint256 id = _bought(4, 0, 4, 1 days);
        (uint256 share,) = shoal.partShare(id, 0);
        address to = makeAddr("to");
        uint256 fee = share / 10;
        Shoal.Proof memory p = _proof(id, 0, shoal.messageFor(1, to, relayer, fee + 1, 0));
        vm.expectRevert(Shoal.FeeTooHigh.selector);
        shoal.claim(id, 0, p, to, relayer, fee + 1, 0);
        p = _proof(id, 0, shoal.messageFor(1, to, relayer, fee, 0));
        shoal.claim(id, 0, p, to, relayer, fee, 0);
        assertEq(token.balanceOf(relayer), fee);
        assertEq(token.balanceOf(to), share - fee);
    }

    function test_a_claim_announces_its_part() public {
        uint256 id = _bought(4, 0, 2, 1 days);
        vm.warp(block.timestamp + 1 days);
        (uint256 share, uint256 back) = shoal.partShare(id, 1);
        address to = makeAddr("to");
        Shoal.Proof memory p = _proof(id, 1, shoal.messageFor(1, to, address(0), 0, 0));
        vm.expectEmit(true, true, true, true);
        emit Shoal.Claimed(id, 1, p.nullifier, to, address(0), share, 0, back, 0);
        shoal.claim(id, 1, p, to, address(0), 0, 0);
    }

    // ------------------------------------------------------------- the counts

    function test_a_proof_made_for_one_part_is_refused_for_another() public {
        uint256 id = _bought(4, 0, 3, 1 days);
        vm.warp(block.timestamp + 3 days);
        address to = makeAddr("to");
        Shoal.Proof memory p = _proof(id, 0, shoal.messageFor(1, to, address(0), 0, 0));
        vm.expectRevert(Shoal.WrongScope.selector);
        shoal.claim(id, 1, p, to, address(0), 0, 0);
        vm.expectRevert(Shoal.WrongScope.selector);
        shoal.claim(id, 2, p, to, address(0), 0, 0);
        shoal.claim(id, 0, p, to, address(0), 0, 0);
    }

    function test_the_scopes_of_the_parts_all_differ() public view {
        for (uint8 a; a < 8; ++a) {
            for (uint8 b = a + 1; b < 8; ++b) {
                assertTrue(shoal.spendScope(5, a) != shoal.spendScope(5, b));
            }
            assertTrue(shoal.spendScope(5, a) != shoal.spendScope(6, a));
        }
    }

    function test_a_part_is_claimed_once_with_one_mark() public {
        uint256 id = _bought(4, 0, 2, 1 days);
        address to = makeAddr("to");
        Shoal.Proof memory p = _proof(id, 0, shoal.messageFor(1, to, address(0), 0, 0));
        shoal.claim(id, 0, p, to, address(0), 0, 0);
        vm.expectRevert(Shoal.TicketAlreadySpent.selector);
        shoal.claim(id, 0, p, to, address(0), 0, 0);
        assertEq(shoal.paidTo(id, p.nullifier), to);
    }

    function test_the_parts_of_a_ticket_go_to_different_addresses() public {
        uint256 id = _bought(4, 0, 3, 1 days);
        vm.warp(block.timestamp + 3 days);
        address a = _claim(id, 0);
        address b = _claim(id, 1);
        address c = _claim(id, 2);
        (uint256 first,) = shoal.partShare(id, 0);
        (uint256 last,) = shoal.partShare(id, 2);
        assertEq(token.balanceOf(a), first);
        assertEq(token.balanceOf(b), first);
        assertEq(token.balanceOf(c), last);
    }

    /// The count holds whatever the verifier says: a part is never paid to
    /// more tickets than the round sold, so a round cannot pay out more than
    /// it bought even if a proof with a new mark were accepted.
    function test_a_part_is_never_paid_more_often_than_there_are_tickets() public {
        uint256 id = _bought(3, 0, 2, 1 days);
        vm.warp(block.timestamp + 1 days);
        for (uint256 i; i < 3; ++i) {
            _claim(id, 0);
        }
        assertEq(shoal.partSpent(id, 0), 3);
        address to = makeAddr("to");
        Shoal.Proof memory p = _proof(id, 0, shoal.messageFor(1, to, address(0), 0, 0));
        vm.expectRevert(Shoal.TicketAlreadySpent.selector);
        shoal.claim(id, 0, p, to, address(0), 0, 0);
        // The other part is untouched by that.
        for (uint256 i; i < 3; ++i) {
            _claim(id, 1);
        }
        assertEq(shoal.partSpent(id, 1), 3);
        assertEq(shoal.roundOf(id).spent, 6);
        p = _proof(id, 1, shoal.messageFor(1, to, address(0), 0, 0));
        vm.expectRevert(Shoal.TicketAlreadySpent.selector);
        shoal.claim(id, 1, p, to, address(0), 0, 0);
    }

    function test_a_backer_pass_is_refused_under_the_scope_of_any_part() public {
        uint256 id = _bought(4, 0, 3, 1 days);
        Shoal.Proof memory p = _proof(id, 0, 1);
        for (uint8 part; part < 3; ++part) {
            p.scope = shoal.spendScope(id, part);
            assertFalse(shoal.isBacker(id, p));
        }
        p.scope = 12345;
        assertTrue(shoal.isBacker(id, p));
    }

    function test_a_failed_round_with_parts_pays_back_at_once_and_whole() public {
        uint256 id = _create(1 days, 4, 30 days);
        _buy(alice, id, 1);
        vm.warp(block.timestamp + 1 hours);
        uint256 before = alice.balance;
        shoal.refund(id, alice);
        assertEq(alice.balance - before, SIZE);
        assertEq(shoal.roundOf(id).spent, 1);
    }
}
