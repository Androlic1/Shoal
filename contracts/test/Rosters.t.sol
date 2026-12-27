// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Shoal} from "../src/Shoal.sol";
import {Rosters} from "../src/Rosters.sol";
import {SealedOpening} from "../src/SealedOpening.sol";
import {OpenFourTypes} from "../src/interfaces/IOpenFourModule.sol";
import {IOpenFourRegistry} from "../src/interfaces/IOpenFour.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {MockCore, MockRegistry, MockToken, MockVerifier} from "./mocks/Mocks.sol";

/// Rosters, and a sealed launch bound to one: the opening round must carry
/// the roster's list and nothing else, when it is named and when it buys.
/// The round contract here is the real Shoal; the proof verifier is a
/// stand-in, as in Invitations.t.sol.
contract RostersTest is Test {
    Shoal shoal;
    Rosters rosters;
    SealedOpening impl;
    MockCore core;
    MockToken token;

    address opener = makeAddr("opener");
    address keeper = makeAddr("keeper");
    address stranger = makeAddr("stranger");
    address constant CORE = address(0xC0DE);
    uint64 constant SEALED_FOR = 1 days;
    uint256 nextCode = 700_000;
    uint256 roster;

    function setUp() public {
        vm.warp(1_800_000_000);
        core = new MockCore();
        token = core.token();
        shoal = new Shoal(
            IOpenFourRegistry(address(new MockRegistry(address(core)))), ISemaphoreVerifier(address(new MockVerifier()))
        );
        rosters = new Rosters();
        impl = new SealedOpening(address(shoal), address(rosters));
        vm.prank(keeper);
        roster = rosters.create("Early members");
    }

    function _codes(uint256 n) internal returns (uint256[] memory c) {
        c = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            c[i] = nextCode++;
        }
    }

    function _add(uint256[] memory codes) internal {
        vm.prank(keeper);
        rosters.add(roster, codes);
    }

    function _module(uint256 rosterId) internal returns (SealedOpening m) {
        bytes memory code = abi.encodePacked(
            hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", address(impl), hex"5af43d82803e903d91602b57fd5bf3"
        );
        address a;
        assembly {
            a := create(0, add(code, 0x20), mload(code))
        }
        m = SealedOpening(a);
        if (rosterId != type(uint256).max) m.init(address(token), CORE, _params(rosterId), "1.0.0");
    }

    function _params(uint256 rosterId) internal view returns (bytes memory) {
        return abi.encode(SealedOpening.Params(opener, SEALED_FOR, rosterId));
    }

    /// A round of the opener's that meets the rules for an opening round, with the given lists.
    function _round(address[] memory wallets, uint256[] memory codes) internal returns (uint256 id) {
        vm.prank(opener);
        id = shoal.createRound(
            Shoal.Terms(
                address(token),
                0.01 ether,
                1,
                30,
                100,
                uint64(block.timestamp + 1 hours),
                uint64(block.timestamp + 2 hours),
                3,
                10,
                address(0),
                0,
                2,
                1 hours
            ),
            wallets,
            codes
        );
    }

    function _all() internal view returns (uint256[] memory) {
        return rosters.membersOf(roster, 0, rosters.sizeOf(roster));
    }

    function _openingBuyAllowed(SealedOpening m, uint256 id) internal returns (bool) {
        // Shoal says a round is buying only inside its own buy; that moment is stood in for here.
        vm.mockCall(address(shoal), abi.encodeWithSignature("buying()"), abi.encode(id));
        OpenFourTypes.TradeContext memory c;
        c.token = address(token);
        c.trader = address(shoal);
        c.amount = 1e18;
        c.isBuy = true;
        c.timestamp = block.timestamp;
        bool allowed = m.evaluate(c).allowed;
        vm.clearMockedCalls();
        return allowed;
    }

    // ---------------------------------------------------------------- rosters

    function test_a_roster_is_kept_by_who_made_it_and_only_grows() public {
        assertEq(rosters.keeperOf(roster), keeper);
        assertEq(rosters.nameOf(roster), "Early members");
        assertEq(rosters.rootOf(roster), 0);
        uint256[] memory first = _codes(3);
        _add(first);
        assertEq(rosters.sizeOf(roster), 3);
        uint256 root = rosters.rootOf(roster);
        assertTrue(root != 0 && rosters.wasRootOf(roster, root));
        assertTrue(rosters.isMember(roster, first[1]));
        assertFalse(rosters.isMember(roster, 12345));
        _add(_codes(2));
        assertEq(rosters.sizeOf(roster), 5);
        // The earlier root is remembered, and the first members are still there, in order.
        assertTrue(rosters.wasRootOf(roster, root));
        assertTrue(rosters.rootOf(roster) != root);
        uint256[] memory page = rosters.membersOf(roster, 1, 2);
        assertEq(page.length, 2);
        assertEq(page[0], first[1]);
        assertEq(page[1], first[2]);
        assertEq(rosters.membersOf(roster, 5, 10).length, 0);
    }

    function test_only_the_keeper_adds_and_nothing_bad_gets_on() public {
        uint256[] memory codes = _codes(2);
        vm.prank(stranger);
        vm.expectRevert(Rosters.NotTheKeeper.selector);
        rosters.add(roster, codes);
        vm.prank(keeper);
        vm.expectRevert(Rosters.NoSuchRoster.selector);
        rosters.add(99, codes);
        vm.prank(keeper);
        vm.expectRevert(Rosters.BadMemberCount.selector);
        rosters.add(roster, new uint256[](0));
        vm.prank(keeper);
        vm.expectRevert(Rosters.BadMemberCount.selector);
        rosters.add(roster, new uint256[](101));
        _add(codes);
        // A code that is already on the roster is refused, and so is zero.
        vm.prank(keeper);
        vm.expectRevert();
        rosters.add(roster, codes);
        uint256[] memory zero = new uint256[](1);
        vm.prank(keeper);
        vm.expectRevert();
        rosters.add(roster, zero);
        // The empty first leaf is not a member.
        assertFalse(rosters.isMember(roster, rosters.EMPTY_LEAF()));
        assertEq(rosters.sizeOf(roster), 2);
    }

    function test_a_roster_needs_a_name() public {
        vm.expectRevert(Rosters.BadName.selector);
        rosters.create("");
        vm.expectRevert(Rosters.BadName.selector);
        rosters.create("0123456789012345678901234567890123456789012345678901234567890123x");
        assertEq(rosters.keeperOf(99), address(0));
    }

    function test_a_roster_holds_no_more_than_a_round_can_carry() public {
        for (uint256 i; i < 40; ++i) {
            _add(_codes(100));
        }
        _add(_codes(95));
        assertEq(rosters.sizeOf(roster), rosters.MAX_MEMBERS());
        uint256[] memory one = _codes(1);
        vm.prank(keeper);
        vm.expectRevert(Rosters.BadMemberCount.selector);
        rosters.add(roster, one);
    }

    function test_a_round_that_lists_the_roster_has_its_root_however_it_was_batched() public {
        _add(_codes(7));
        _add(_codes(6));
        uint256[] memory all = _all();
        // The opener lists the same codes in other batches: ten, then three.
        uint256[] memory head = new uint256[](10);
        uint256[] memory tail = new uint256[](3);
        for (uint256 i; i < 13; ++i) {
            if (i < 10) head[i] = all[i];
            else tail[i - 10] = all[i];
        }
        uint256 id = _round(new address[](0), head);
        vm.prank(opener);
        shoal.invitePrivately(id, tail);
        (uint256 root,, uint256 size) = shoal.invitationTreeOf(id);
        assertEq(root, rosters.rootOf(roster));
        assertEq(size, 14);
    }

    // ------------------------------------------------- a launch bound to one

    function test_a_launch_is_bound_to_a_roster_that_exists_and_is_not_the_openers() public {
        SealedOpening blank = _module(type(uint256).max);
        vm.expectRevert("SealedOpening: no such roster");
        blank.init(address(token), CORE, _params(99), "1.0.0");
        vm.prank(opener);
        uint256 own = rosters.create("My friends");
        vm.expectRevert("SealedOpening: the opener keeps the roster");
        blank.init(address(token), CORE, _params(own), "1.0.0");
        SealedOpening m = _module(roster);
        assertEq(m.roster(), roster);
        assertEq(m.rosters(), address(rosters));
        assertEq(m.rosterRoot(), 0);
        assertEq(_module(0).roster(), 0);
    }

    function test_the_opening_round_of_a_bound_launch_is_named_with_the_rosters_list() public {
        _add(_codes(12));
        SealedOpening m = _module(roster);
        uint256 id = _round(new address[](0), _all());
        assertTrue(m.meetsOpeningRules(id));
        vm.prank(opener);
        m.nameOpeningRound(id);
        assertEq(m.openingRound(), id);
        assertEq(m.rosterRoot(), rosters.rootOf(roster));
        assertTrue(_openingBuyAllowed(m, id));
    }

    function test_a_round_open_to_all_cannot_open_a_bound_launch() public {
        _add(_codes(12));
        SealedOpening m = _module(roster);
        uint256 id = _round(new address[](0), new uint256[](0));
        assertFalse(m.meetsOpeningRules(id));
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(SealedOpening.OpeningRoundIsNotTheRoster.selector, roster, 0));
        m.nameOpeningRound(id);
    }

    function test_a_list_of_the_openers_own_cannot_open_a_bound_launch() public {
        _add(_codes(12));
        SealedOpening m = _module(roster);
        // Ten codes that are not the roster's.
        uint256 own = _round(new address[](0), _codes(10));
        (uint256 ownRoot,,) = shoal.invitationTreeOf(own);
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(SealedOpening.OpeningRoundIsNotTheRoster.selector, roster, ownRoot));
        m.nameOpeningRound(own);
        // The roster's codes with one of the opener's behind them.
        uint256[] memory all = _all();
        uint256[] memory more = new uint256[](13);
        for (uint256 i; i < 12; ++i) {
            more[i] = all[i];
        }
        more[12] = nextCode++;
        uint256 padded = _round(new address[](0), more);
        assertFalse(m.meetsOpeningRules(padded));
        vm.prank(opener);
        vm.expectRevert();
        m.nameOpeningRound(padded);
        // The roster's codes in another order.
        (all[0], all[1]) = (all[1], all[0]);
        uint256 shuffled = _round(new address[](0), all);
        vm.prank(opener);
        vm.expectRevert();
        m.nameOpeningRound(shuffled);
        assertEq(m.openingRound(), 0);
    }

    function test_a_wallet_invited_by_address_cannot_ride_along() public {
        _add(_codes(12));
        SealedOpening m = _module(roster);
        address[] memory wallets = new address[](1);
        wallets[0] = opener;
        uint256 id = _round(wallets, _all());
        assertFalse(m.meetsOpeningRules(id));
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(SealedOpening.OpeningRoundInvitesByAddress.selector, 1));
        m.nameOpeningRound(id);
    }

    function test_a_code_or_a_wallet_added_after_naming_keeps_the_round_from_buying() public {
        _add(_codes(12));
        SealedOpening m = _module(roster);
        uint256 id = _round(new address[](0), _all());
        vm.prank(opener);
        m.nameOpeningRound(id);
        assertTrue(_openingBuyAllowed(m, id));
        // The opener slips in a code of their own.
        uint256 snapshot = vm.snapshotState();
        vm.prank(opener);
        shoal.invitePrivately(id, _codes(1));
        assertFalse(_openingBuyAllowed(m, id));
        assertFalse(m.meetsOpeningRules(id));
        vm.revertToState(snapshot);
        // Or a wallet by address.
        address[] memory wallets = new address[](1);
        wallets[0] = opener;
        vm.prank(opener);
        shoal.invite(id, wallets);
        assertFalse(_openingBuyAllowed(m, id));
    }

    function test_a_roster_that_grows_after_the_round_is_named_changes_nothing() public {
        _add(_codes(12));
        SealedOpening m = _module(roster);
        uint256 id = _round(new address[](0), _all());
        vm.prank(opener);
        m.nameOpeningRound(id);
        _add(_codes(4));
        assertTrue(m.rosterRoot() != rosters.rootOf(roster));
        assertTrue(m.meetsOpeningRules(id));
        assertTrue(_openingBuyAllowed(m, id));
    }

    function test_a_round_that_leaves_members_out_cannot_open_a_bound_launch() public {
        _add(_codes(12));
        SealedOpening m = _module(roster);
        // The opener copies the roster, and the keeper then adds four members before the round is named.
        uint256 id = _round(new address[](0), _all());
        uint256[] memory late = _codes(4);
        _add(late);
        (uint256 root,,) = shoal.invitationTreeOf(id);
        assertTrue(rosters.wasRootOf(roster, root));
        assertFalse(m.meetsOpeningRules(id));
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(SealedOpening.OpeningRoundIsNotTheRoster.selector, roster, root));
        m.nameOpeningRound(id);
        // With the four the roster gained, the round is the roster again.
        vm.prank(opener);
        shoal.invitePrivately(id, late);
        assertTrue(m.meetsOpeningRules(id));
        vm.prank(opener);
        m.nameOpeningRound(id);
        assertEq(m.rosterRoot(), rosters.rootOf(roster));
    }

    function test_an_opening_round_has_room_for_every_member() public {
        // The round sells 100 tickets, 3 to a wallet: 33 members fit and 34 do not.
        _add(_codes(33));
        SealedOpening m = _module(roster);
        uint256 fits = _round(new address[](0), _all());
        assertTrue(m.meetsOpeningRules(fits));
        _add(_codes(1));
        uint256 full = _round(new address[](0), _all());
        assertFalse(m.meetsOpeningRules(full));
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(SealedOpening.OpeningRoundHasNoRoomForTheRoster.selector, 34, 3, 100));
        m.nameOpeningRound(full);
    }

    function test_an_opening_round_sells_for_ten_minutes_after_it_is_named() public {
        _add(_codes(12));
        SealedOpening m = _module(roster);
        uint256 id = _round(new address[](0), _all());
        uint64 closes = uint64(block.timestamp + 1 hours);
        // One second less than ten minutes before the sale closes, it is too late to name the round.
        vm.warp(closes - 10 minutes + 1);
        assertFalse(m.meetsOpeningRules(id));
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(SealedOpening.OpeningRoundSellsTooBriefly.selector, closes, closes + 1));
        m.nameOpeningRound(id);
        vm.warp(closes - 10 minutes);
        assertTrue(m.meetsOpeningRules(id));
        vm.prank(opener);
        m.nameOpeningRound(id);
        // Once named, the round goes on meeting the rules as its sale runs out.
        vm.warp(closes - 1);
        assertTrue(m.meetsOpeningRules(id));
    }

    function test_a_launch_with_no_roster_takes_any_list() public {
        SealedOpening m = _module(0);
        uint256 id = _round(new address[](0), new uint256[](0));
        vm.prank(opener);
        m.nameOpeningRound(id);
        assertEq(m.rosterRoot(), 0);
        assertTrue(_openingBuyAllowed(m, id));
    }

    function test_another_round_is_still_refused_while_a_bound_launch_is_sealed() public {
        _add(_codes(12));
        SealedOpening m = _module(roster);
        uint256 id = _round(new address[](0), _all());
        uint256 other = _round(new address[](0), _all());
        vm.prank(opener);
        m.nameOpeningRound(id);
        assertFalse(_openingBuyAllowed(m, other));
    }
}
