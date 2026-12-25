// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Shoal} from "../src/Shoal.sol";
import {IOpenFourRegistry} from "../src/interfaces/IOpenFour.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {MockCore, MockRegistry, MockToken, MockVerifier} from "./mocks/Mocks.sol";

/// Two terms a round may be opened with, both fixed at creation: a list of
/// invited wallets, the only ones that may buy tickets, and a delay between
/// the buy and the first claim.
contract TermsTest is Test {
    Shoal shoal;
    MockCore core;
    MockToken token;

    address opener = makeAddr("opener");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address bot = makeAddr("bot");
    address fresh = makeAddr("fresh");
    address relayer = makeAddr("relayer");

    uint256 constant SIZE = 0.01 ether;
    uint256 constant MIN_OUT = 5_000e18; // per ticket; the mock sells 10,000 per ticket
    uint256 nextCommitment = 1000;

    event Invited(uint256 indexed id, address[] wallets);

    function setUp() public {
        core = new MockCore();
        token = core.token();
        shoal = new Shoal(
            IOpenFourRegistry(address(new MockRegistry(address(core)))), ISemaphoreVerifier(address(new MockVerifier()))
        );
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);
        vm.deal(carol, 100 ether);
        vm.deal(bot, 100 ether);
        vm.deal(relayer, 1 ether);
    }

    // ---------------------------------------------------------------- helpers

    function _list(address a) internal pure returns (address[] memory l) {
        l = new address[](1);
        l[0] = a;
    }

    function _list(address a, address b) internal pure returns (address[] memory l) {
        l = new address[](2);
        l[0] = a;
        l[1] = b;
    }

    function _many(uint256 n, uint160 from) internal pure returns (address[] memory l) {
        l = new address[](n);
        for (uint256 i; i < n; ++i) {
            l[i] = address(from + uint160(i));
        }
    }

    function _create(uint32 perWallet, uint32 minWallets, uint32 claimDelay, address[] memory invited)
        internal
        returns (uint256 id)
    {
        vm.prank(opener);
        id = shoal.createRound(
            Shoal.Terms(
                address(token),
                SIZE,
                MIN_OUT,
                2,
                100,
                uint64(vm.getBlockTimestamp() + 1 hours),
                uint64(vm.getBlockTimestamp() + 2 hours),
                perWallet,
                minWallets,
                address(0),
                claimDelay,
                1,
                0
            ),
            invited,
            new uint256[](0)
        );
    }

    function _commitments(uint256 n) internal returns (uint256[] memory c) {
        c = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            c[i] = nextCommitment++;
        }
    }

    function _buy(address who, uint256 id, uint256 n) internal {
        uint256[] memory c = _commitments(n);
        vm.prank(who);
        shoal.buyTickets{value: n * SIZE}(id, c);
    }

    function _proof(uint256 id, uint256 nullifier, uint256 message) internal view returns (Shoal.Proof memory p) {
        (uint256 root, uint256 depth,) = shoal.treeOf(id);
        p.merkleTreeDepth = depth;
        p.merkleTreeRoot = root;
        p.nullifier = nullifier;
        p.message = message;
        p.scope = shoal.spendScope(id, 0);
    }

    function _claim(uint256 id, uint256 nullifier, address to) internal {
        shoal.claim(id, 0, _proof(id, nullifier, shoal.messageFor(1, to, address(0), 0, 0)), to, address(0), 0, 0);
    }

    // ------------------------------------------------------------ invitations

    function test_a_round_without_a_list_is_open_to_all() public {
        uint256 id = _create(0, 0, 0, new address[](0));
        assertEq(shoal.invitedCount(id), 0);
        assertEq(shoal.roundOf(id).invited, 0);
        assertTrue(shoal.isInvited(id, bot));
        _buy(bot, id, 1);
        assertEq(shoal.roundOf(id).tickets, 1);
    }

    function test_only_invited_wallets_buy_tickets() public {
        address[] memory l = _list(alice, bob);
        vm.expectEmit(true, false, false, true, address(shoal));
        emit Invited(1, l);
        uint256 id = _create(0, 0, 0, l);
        assertEq(shoal.invitedCount(id), 2);
        assertTrue(shoal.isInvited(id, alice));
        assertTrue(shoal.isInvited(id, bob));
        assertFalse(shoal.isInvited(id, bot));
        assertFalse(shoal.isInvited(id, opener)); // the opener is not invited by opening

        _buy(alice, id, 2);
        _buy(bob, id, 1);
        uint256[] memory c = _commitments(1);
        vm.prank(bot);
        vm.expectRevert(Shoal.NotInvited.selector);
        shoal.buyTickets{value: SIZE}(id, c);
        vm.prank(opener);
        vm.deal(opener, 1 ether);
        vm.expectRevert(Shoal.NotInvited.selector);
        shoal.buyTickets{value: SIZE}(id, c);
        assertEq(shoal.roundOf(id).tickets, 3);
        assertEq(shoal.roundOf(id).wallets, 2);
        assertEq(address(shoal).balance, 3 * SIZE);
    }

    /// An invited wallet cannot buy for someone else's benefit by lending its place: the list is of senders.
    function test_an_invitation_is_for_the_wallet_that_sends_the_purchase() public {
        uint256 id = _create(0, 0, 0, _list(alice));
        // A contract that alice calls is another sender.
        Forwarder f = new Forwarder(shoal);
        uint256[] memory c = _commitments(1);
        vm.prank(alice);
        vm.expectRevert(Shoal.NotInvited.selector);
        f.buy{value: SIZE}(id, c);
    }

    function test_an_invited_round_in_a_quote_asset_refuses_the_uninvited() public {
        MockToken usd = new MockToken();
        core.setQuote(address(usd));
        uint256 id = _create(0, 0, 0, _list(alice));
        usd.mint(alice, 1 ether);
        usd.mint(bot, 1 ether);
        vm.prank(alice);
        usd.approve(address(shoal), type(uint256).max);
        vm.prank(bot);
        usd.approve(address(shoal), type(uint256).max);
        uint256[] memory c = _commitments(1);
        vm.prank(bot);
        vm.expectRevert(Shoal.NotInvited.selector);
        shoal.buyTickets(id, c);
        assertEq(usd.balanceOf(bot), 1 ether);
        vm.prank(alice);
        shoal.buyTickets(id, c);
        assertEq(usd.balanceOf(address(shoal)), SIZE);
    }

    function test_the_opener_widens_the_list_while_tickets_are_sold() public {
        uint256 id = _create(0, 0, 0, _list(alice));
        uint256[] memory c = _commitments(1);
        vm.prank(carol);
        vm.expectRevert(Shoal.NotInvited.selector);
        shoal.buyTickets{value: SIZE}(id, c);

        address[] memory more = _list(carol, bob);
        vm.expectEmit(true, false, false, true, address(shoal));
        emit Invited(id, more);
        vm.prank(opener);
        shoal.invite(id, more);
        assertEq(shoal.invitedCount(id), 3);
        vm.prank(carol);
        shoal.buyTickets{value: SIZE}(id, c);
        // Those invited first stay invited.
        _buy(alice, id, 1);
        assertEq(shoal.roundOf(id).tickets, 2);
    }

    function test_a_wallet_named_twice_or_the_zero_address_is_not_counted() public {
        address[] memory l = new address[](4);
        l[0] = alice;
        l[1] = alice;
        l[2] = address(0);
        l[3] = bob;
        uint256 id = _create(0, 0, 0, l);
        assertEq(shoal.invitedCount(id), 2);
        vm.prank(opener);
        shoal.invite(id, _list(alice, carol));
        assertEq(shoal.invitedCount(id), 3);
        // Naming only wallets that are on the list already changes nothing.
        vm.prank(opener);
        shoal.invite(id, _list(alice, bob));
        assertEq(shoal.invitedCount(id), 3);
    }

    function test_a_list_that_names_nobody_is_refused() public {
        address[] memory l = new address[](2);
        vm.expectRevert(Shoal.TooFewInvited.selector);
        this.create(0, 0, 0, l);
    }

    function test_nobody_but_the_opener_invites() public {
        uint256 id = _create(0, 0, 0, _list(alice));
        vm.prank(bot);
        vm.expectRevert(Shoal.NotTheOpener.selector);
        shoal.invite(id, _list(bot));
        // Not an invited wallet either.
        vm.prank(alice);
        vm.expectRevert(Shoal.NotTheOpener.selector);
        shoal.invite(id, _list(bot));
        assertFalse(shoal.isInvited(id, bot));
        assertEq(shoal.invitedCount(id), 1);
    }

    function test_a_round_opened_to_all_cannot_be_closed_to_a_list() public {
        uint256 id = _create(0, 0, 0, new address[](0));
        vm.prank(opener);
        vm.expectRevert(Shoal.NotInviteOnly.selector);
        shoal.invite(id, _list(alice));
        assertEq(shoal.invitedCount(id), 0);
        _buy(bot, id, 1);
    }

    function test_the_list_is_fixed_once_the_sale_closes() public {
        uint256 id = _create(0, 0, 0, _list(alice, bob));
        _buy(alice, id, 1);
        _buy(bob, id, 1);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Ready));
        shoal.invite(id, _list(carol));
        shoal.execute(id);
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Bought));
        shoal.invite(id, _list(carol));
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.None));
        shoal.invite(99, _list(carol));
    }

    function test_one_call_names_at_most_three_hundred_wallets() public {
        assertEq(shoal.MAX_INVITES_PER_CALL(), 300);
        vm.expectRevert(Shoal.BadInviteCount.selector);
        this.create(0, 0, 0, _many(301, 0x5000));
        uint256 id = _create(0, 0, 0, _many(300, 0x5000));
        assertEq(shoal.invitedCount(id), 300);
        vm.prank(opener);
        vm.expectRevert(Shoal.BadInviteCount.selector);
        shoal.invite(id, _many(301, 0x9000));
        vm.prank(opener);
        vm.expectRevert(Shoal.BadInviteCount.selector);
        shoal.invite(id, new address[](0));
        // More than one call's worth is invited over several calls.
        vm.prank(opener);
        shoal.invite(id, _many(300, 0x9000));
        assertEq(shoal.invitedCount(id), 600);
        assertTrue(shoal.isInvited(id, address(0x9000 + 299)));
    }

    /// With a least number of wallets, a list shorter than it could never make its buy.
    function test_a_wallet_floor_needs_at_least_as_many_invited_wallets() public {
        // At least 3 wallets, at most 4 tickets a wallet, room for 100: the cap rule holds.
        vm.expectRevert(Shoal.TooFewInvited.selector);
        this.create(4, 3, 0, _list(alice, bob));
        // The same wallet twice does not make three.
        address[] memory l = new address[](3);
        l[0] = alice;
        l[1] = bob;
        l[2] = alice;
        vm.expectRevert(Shoal.TooFewInvited.selector);
        this.create(4, 3, 0, l);
        l[2] = carol;
        uint256 id = _create(4, 3, 0, l);
        assertEq(shoal.invitedCount(id), 3);
        // A floor without a list is as before.
        _create(4, 3, 0, new address[](0));
    }

    /// The rule that fewer wallets than the floor cannot take every ticket is
    /// kept for invited rounds: a list does not stand in for the cap.
    function test_an_invited_round_with_a_floor_still_needs_its_cap() public {
        address[] memory l = new address[](3);
        l[0] = alice;
        l[1] = bob;
        l[2] = carol;
        vm.expectRevert(Shoal.BadTicketCount.selector);
        this.create(0, 3, 0, l); // no cap
        vm.expectRevert(Shoal.BadTicketCount.selector);
        this.create(50, 3, 0, l); // two wallets could take all 100
    }

    function test_an_invited_round_keeps_its_cap_and_its_floor() public {
        address[] memory l = new address[](3);
        l[0] = alice;
        l[1] = bob;
        l[2] = carol;
        uint256 id = _create(2, 3, 0, l);
        _buy(alice, id, 2);
        uint256[] memory c = _commitments(1);
        vm.prank(alice);
        vm.expectRevert(Shoal.WalletLimit.selector);
        shoal.buyTickets{value: SIZE}(id, c);
        _buy(bob, id, 2);
        // Two of three invited wallets came: the floor fails the round, and they are paid back.
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        assertEq(uint8(shoal.stateOf(id)), uint8(Shoal.State.Failed));
        uint256 before = alice.balance;
        shoal.refund(id, alice);
        assertEq(alice.balance, before + 2 * SIZE);
    }

    function test_an_invited_round_buys_and_pays_like_any_other() public {
        uint256 id = _create(0, 0, 0, _list(alice, bob));
        _buy(alice, id, 2);
        _buy(bob, id, 1);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        // Anyone makes the buy and anyone claims: the list is about tickets only.
        vm.prank(bot);
        shoal.execute(id);
        vm.prank(bot);
        _claim(id, 1, fresh);
        assertEq(token.balanceOf(fresh), 10_000e18);
    }

    function testFuzz_only_the_listed_buy(address who, uint8 listed) public {
        vm.assume(who != address(0) && who.code.length == 0 && uint160(who) > 0x10000);
        address[] memory l = _many(bound(listed, 1, 40), 0x7000);
        uint256 id = _create(0, 0, 0, l);
        vm.deal(who, 1 ether);
        uint256[] memory c = _commitments(1);
        bool onList;
        for (uint256 i; i < l.length; ++i) {
            if (l[i] == who) onList = true;
        }
        assertEq(shoal.isInvited(id, who), onList);
        vm.prank(who);
        if (!onList) vm.expectRevert(Shoal.NotInvited.selector);
        shoal.buyTickets{value: SIZE}(id, c);
        assertEq(shoal.roundOf(id).tickets, onList ? 1 : 0);
    }

    // ------------------------------------------------------------ claim delay

    function _boughtWithDelay(uint32 delay) internal returns (uint256 id, uint256 boughtAt) {
        id = _create(0, 0, delay, new address[](0));
        _buy(alice, id, 3);
        vm.warp(vm.getBlockTimestamp() + 1 hours + 7);
        shoal.execute(id);
        boughtAt = vm.getBlockTimestamp();
    }

    function test_a_round_without_a_delay_is_claimed_at_once() public {
        (uint256 id, uint256 boughtAt) = _boughtWithDelay(0);
        assertEq(shoal.roundOf(id).boughtAt, boughtAt);
        assertEq(shoal.claimsOpenAt(id), boughtAt);
        _claim(id, 1, fresh);
        assertEq(token.balanceOf(fresh), 10_000e18);
    }

    function test_claims_open_exactly_when_the_delay_has_passed() public {
        (uint256 id, uint256 boughtAt) = _boughtWithDelay(1 hours);
        uint256 openAt = boughtAt + 1 hours;
        assertEq(shoal.roundOf(id).claimDelay, 1 hours);
        assertEq(shoal.claimsOpenAt(id), openAt);

        Shoal.Proof memory p = _proof(id, 1, shoal.messageFor(1, fresh, address(0), 0, 0));
        vm.expectRevert(abi.encodeWithSelector(Shoal.ClaimsNotOpen.selector, openAt));
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        vm.warp(openAt - 1);
        vm.expectRevert(abi.encodeWithSelector(Shoal.ClaimsNotOpen.selector, openAt));
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        assertFalse(shoal.nullifierUsed(id, 1));
        assertEq(token.balanceOf(fresh), 0);

        vm.warp(openAt);
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        assertEq(token.balanceOf(fresh), 10_000e18);
        vm.warp(openAt + 30 days);
        _claim(id, 2, fresh);
        assertEq(token.balanceOf(fresh), 20_000e18);
    }

    function test_a_relayed_claim_with_a_gift_waits_like_any_other() public {
        (uint256 id, uint256 boughtAt) = _boughtWithDelay(1 days);
        uint256 fee = 500e18;
        uint256 gift = 0.001 ether;
        Shoal.Proof memory p = _proof(id, 1, shoal.messageFor(1, fresh, relayer, fee, gift));
        vm.prank(relayer);
        vm.expectRevert(abi.encodeWithSelector(Shoal.ClaimsNotOpen.selector, boughtAt + 1 days));
        shoal.claim{value: gift}(id, 0, p, fresh, relayer, fee, gift);
        assertEq(relayer.balance, 1 ether);
        vm.warp(boughtAt + 1 days);
        vm.prank(relayer);
        shoal.claim{value: gift}(id, 0, p, fresh, relayer, fee, gift);
        assertEq(token.balanceOf(fresh), 10_000e18 - fee);
        assertEq(token.balanceOf(relayer), fee);
        assertEq(fresh.balance, gift);
    }

    function test_a_delayed_round_in_a_quote_asset_pays_share_and_leftover_after_the_delay() public {
        MockToken usd = new MockToken();
        core.setQuote(address(usd));
        usd.mint(alice, 1 ether);
        vm.prank(alice);
        usd.approve(address(shoal), type(uint256).max);
        uint256 id = _create(0, 0, 1 hours, new address[](0));
        uint256[] memory c = _commitments(4);
        vm.prank(alice);
        shoal.buyTickets(id, c);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        // Half of what the pot could buy is on sale, so half of every ticket is left over.
        core.setStock(4 * 5_000e18);
        shoal.execute(id);
        uint256 openAt = vm.getBlockTimestamp() + 1 hours;
        assertEq(shoal.claimsOpenAt(id), openAt);
        assertEq(shoal.roundOf(id).backPerTicket, SIZE / 2);

        Shoal.Proof memory p = _proof(id, 1, shoal.messageFor(1, fresh, address(0), 0, 0));
        vm.warp(openAt - 1);
        vm.expectRevert(abi.encodeWithSelector(Shoal.ClaimsNotOpen.selector, openAt));
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        assertEq(usd.balanceOf(fresh), 0);
        vm.warp(openAt);
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        assertEq(token.balanceOf(fresh), 5_000e18);
        assertEq(usd.balanceOf(fresh), SIZE / 2);
        for (uint256 n = 2; n <= 4; ++n) {
            _claim(id, n, fresh);
        }
        assertEq(usd.balanceOf(address(shoal)), 0);
        assertEq(token.balanceOf(address(shoal)), 0);
    }

    function test_the_delay_is_at_most_thirty_days() public {
        assertEq(shoal.MAX_CLAIM_DELAY(), 30 days);
        vm.expectRevert(Shoal.BadTimes.selector);
        this.create(0, 0, 30 days + 1, new address[](0));
        uint256 id = _create(0, 0, 30 days, new address[](0));
        assertEq(shoal.roundOf(id).claimDelay, 30 days);
    }

    /// The delay counts from the buy, whenever in its window the buy is made.
    function test_the_delay_counts_from_the_buy_not_from_the_close() public {
        uint256 id = _create(0, 0, 1 hours, new address[](0));
        _buy(alice, id, 2);
        assertEq(shoal.claimsOpenAt(id), 0); // not bought yet
        uint256 executeEnd = shoal.roundOf(id).executeEnd;
        vm.warp(executeEnd - 1);
        shoal.execute(id);
        assertEq(shoal.claimsOpenAt(id), executeEnd - 1 + 1 hours);
        Shoal.Proof memory p = _proof(id, 1, shoal.messageFor(1, fresh, address(0), 0, 0));
        vm.warp(executeEnd + 30 minutes);
        vm.expectRevert(abi.encodeWithSelector(Shoal.ClaimsNotOpen.selector, executeEnd - 1 + 1 hours));
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
    }

    function test_a_failed_round_pays_back_without_waiting_for_the_delay() public {
        vm.prank(opener);
        uint256 id = shoal.createRound(
            Shoal.Terms(
                address(token),
                SIZE,
                MIN_OUT,
                5,
                100,
                uint64(vm.getBlockTimestamp() + 1 hours),
                uint64(vm.getBlockTimestamp() + 2 hours),
                0,
                0,
                address(0),
                30 days,
                1,
                0
            ),
            new address[](0),
            new uint256[](0)
        );
        _buy(alice, id, 2);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        assertEq(uint8(shoal.stateOf(id)), uint8(Shoal.State.Failed));
        assertEq(shoal.claimsOpenAt(id), 0);
        uint256 before = alice.balance;
        shoal.refund(id, alice);
        assertEq(alice.balance, before + 2 * SIZE);
    }

    function test_a_backer_pass_does_not_wait_for_the_delay() public {
        (uint256 id,) = _boughtWithDelay(7 days);
        Shoal.Proof memory p = _proof(id, 9, 1);
        p.scope = 12345;
        assertTrue(shoal.isBacker(id, p));
    }

    function test_a_delayed_claim_leaves_the_ticket_unspent_and_other_rounds_alone() public {
        (uint256 slow,) = _boughtWithDelay(1 days);
        uint256 quick = _create(0, 0, 0, new address[](0));
        _buy(bob, quick, 2);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        shoal.execute(quick);
        _claim(quick, 1, fresh);
        Shoal.Proof memory p = _proof(slow, 1, shoal.messageFor(1, fresh, address(0), 0, 0));
        vm.expectRevert(); // an hour into a day's delay
        shoal.claim(slow, 0, p, fresh, address(0), 0, 0);
        assertEq(shoal.roundOf(slow).spent, 0);
        assertEq(token.balanceOf(fresh), 10_000e18);
    }

    function testFuzz_no_claim_before_the_delay_and_every_claim_after(uint32 delay, uint32 wait) public {
        delay = uint32(bound(delay, 0, 30 days));
        wait = uint32(bound(wait, 0, 40 days));
        (uint256 id, uint256 boughtAt) = _boughtWithDelay(delay);
        vm.warp(boughtAt + wait);
        Shoal.Proof memory p = _proof(id, 1, shoal.messageFor(1, fresh, address(0), 0, 0));
        if (wait < delay) {
            vm.expectRevert(abi.encodeWithSelector(Shoal.ClaimsNotOpen.selector, boughtAt + delay));
            shoal.claim(id, 0, p, fresh, address(0), 0, 0);
            assertEq(token.balanceOf(fresh), 0);
        } else {
            shoal.claim(id, 0, p, fresh, address(0), 0, 0);
            assertEq(token.balanceOf(fresh), 10_000e18);
        }
    }

    // ---------------------------------------------------------- both together

    function test_an_invited_and_delayed_round_runs_its_whole_course() public {
        uint256 id = _create(2, 2, 1 hours, _list(alice, bob));
        _buy(alice, id, 2);
        _buy(bob, id, 2);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        shoal.execute(id);
        uint256 openAt = shoal.claimsOpenAt(id);
        vm.warp(openAt);
        for (uint256 n = 1; n <= 4; ++n) {
            _claim(id, n, fresh);
        }
        assertEq(token.balanceOf(fresh), 40_000e18);
        assertEq(token.balanceOf(address(shoal)), 0);
    }

    /// Called through `this`, so that a refusal at creation can be expected.
    function create(uint32 perWallet, uint32 minWallets, uint32 claimDelay, address[] memory invited)
        external
        returns (uint256)
    {
        return _create(perWallet, minWallets, claimDelay, invited);
    }
}

/// Buys tickets with whatever it is sent, for whoever calls it.
contract Forwarder {
    Shoal immutable shoal;

    constructor(Shoal shoal_) {
        shoal = shoal_;
    }

    function buy(uint256 id, uint256[] calldata commitments) external payable {
        shoal.buyTickets{value: msg.value}(id, commitments);
    }
}
