// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Shoal} from "../src/Shoal.sol";
import {IOpenFourRegistry} from "../src/interfaces/IOpenFour.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {MockCore, MockRegistry, MockToken, MockVerifier} from "./mocks/Mocks.sol";

/// Private invitations: the opener publishes commitments, and whoever holds
/// the key of one takes tickets from any wallet. The proof verifier is a
/// stand-in here; real invitation proofs are checked in Proofs.t.sol.
contract InvitationsTest is Test {
    Shoal shoal;
    MockCore core;
    MockToken token;
    MockVerifier verifier;

    address opener = makeAddr("opener");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");

    uint256 constant SIZE = 0.01 ether;
    uint256 nextCommitment = 1000;
    uint256 nextCode = 900_000;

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
        vm.deal(carol, 100 ether);
    }

    function _codes(uint256 n) internal returns (uint256[] memory c) {
        c = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            c[i] = nextCode++;
        }
    }

    function _tickets(uint256 n) internal returns (uint256[] memory c) {
        c = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            c[i] = nextCommitment++;
        }
    }

    function _open(uint32 perWallet, uint32 minWallets, address[] memory wallets, uint256[] memory codes)
        internal
        returns (uint256 id)
    {
        vm.prank(opener);
        id = shoal.createRound(
            Shoal.Terms(
                address(token),
                SIZE,
                1,
                2,
                100,
                uint64(block.timestamp + 1 hours),
                uint64(block.timestamp + 2 hours),
                perWallet,
                minWallets,
                address(0),
                0,
                1,
                0
            ),
            wallets,
            codes
        );
    }

    function _private(uint256 n) internal returns (uint256 id) {
        id = _open(0, 0, new address[](0), _codes(n));
    }

    /// The proof of invitation `mark` for a purchase of `c` by `who`.
    function _proof(uint256 id, uint256 mark, address who, uint256[] memory c)
        internal
        view
        returns (Shoal.Proof memory p)
    {
        (uint256 root, uint256 depth,) = shoal.invitationTreeOf(id);
        p.merkleTreeDepth = depth;
        p.merkleTreeRoot = root;
        p.nullifier = mark;
        p.message = shoal.invitationMessage(who, c);
        p.scope = shoal.invitationScope(id);
    }

    function _take(uint256 id, uint256 mark, address who, uint256 n) internal {
        uint256[] memory c = _tickets(n);
        Shoal.Proof memory p = _proof(id, mark, who, c);
        vm.prank(who);
        shoal.buyTicketsInvited{value: n * SIZE}(id, c, p);
    }

    // ---------------------------------------------------------------- the list

    function test_a_round_records_its_private_invitations() public {
        uint256[] memory codes = _codes(5);
        uint256 id = _open(0, 0, new address[](0), codes);
        assertEq(shoal.roundOf(id).invitations, 5);
        assertEq(shoal.invitedCount(id), 0);
        (uint256 root, uint256 depth, uint256 size) = shoal.invitationTreeOf(id);
        assertEq(size, 6, "the invitations and the empty first leaf");
        assertEq(depth, 3);
        assertTrue(root != 0);
        uint256[] memory read = shoal.invitationsOf(id, 0, 10);
        assertEq(read.length, 5);
        for (uint256 i; i < 5; ++i) {
            assertEq(read[i], codes[i]);
        }
        assertEq(shoal.invitationsOf(id, 3, 10).length, 2);
        assertEq(shoal.invitationsOf(id, 5, 10).length, 0);
    }

    function test_private_invitations_are_announced() public {
        uint256[] memory codes = _codes(3);
        vm.expectEmit(true, true, true, true);
        emit Shoal.InvitedPrivately(1, codes);
        _open(0, 0, new address[](0), codes);
    }

    function test_a_round_open_to_all_has_no_invitation_tree() public {
        uint256 id = _open(0, 0, new address[](0), new uint256[](0));
        (uint256 root, uint256 depth, uint256 size) = shoal.invitationTreeOf(id);
        assertEq(root + depth + size, 0);
        assertTrue(shoal.isInvited(id, alice));
    }

    function test_no_wallet_is_on_a_list_of_private_invitations() public {
        uint256 id = _private(3);
        assertFalse(shoal.isInvited(id, alice));
        uint256[] memory c = _tickets(1);
        vm.prank(alice);
        vm.expectRevert(Shoal.NotInvited.selector);
        shoal.buyTickets{value: SIZE}(id, c);
    }

    function test_the_opener_adds_private_invitations_while_tickets_are_sold() public {
        uint256 id = _private(2);
        uint256[] memory more = _codes(3);
        vm.prank(opener);
        shoal.invitePrivately(id, more);
        assertEq(shoal.roundOf(id).invitations, 5);
        (,, uint256 size) = shoal.invitationTreeOf(id);
        assertEq(size, 6);
        vm.warp(block.timestamp + 1 hours);
        more = _codes(1);
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.invitePrivately(id, more);
    }

    function test_nobody_but_the_opener_adds_private_invitations() public {
        uint256 id = _private(2);
        uint256[] memory more = _codes(1);
        vm.prank(alice);
        vm.expectRevert(Shoal.NotTheOpener.selector);
        shoal.invitePrivately(id, more);
    }

    function test_a_round_opened_to_all_takes_no_private_invitations_later() public {
        uint256 id = _open(0, 0, new address[](0), new uint256[](0));
        uint256[] memory more = _codes(1);
        vm.prank(opener);
        vm.expectRevert(Shoal.NotInviteOnly.selector);
        shoal.invitePrivately(id, more);
    }

    function test_a_round_with_a_list_of_wallets_can_add_private_invitations_and_the_other_way() public {
        address[] memory wallets = new address[](1);
        wallets[0] = alice;
        uint256 id = _open(0, 0, wallets, new uint256[](0));
        uint256[] memory more = _codes(2);
        vm.prank(opener);
        shoal.invitePrivately(id, more);
        assertEq(shoal.roundOf(id).invitations, 2);

        uint256 other = _private(1);
        vm.prank(opener);
        shoal.invite(other, wallets);
        assertEq(shoal.invitedCount(other), 1);
        assertTrue(shoal.isInvited(other, alice));
    }

    function test_one_call_takes_a_hundred_private_invitations_and_no_more() public {
        uint256[] memory many = _codes(101);
        vm.prank(opener);
        vm.expectRevert(Shoal.BadInviteCount.selector);
        shoal.createRound(_termsOf(), new address[](0), many);
        uint256 id = _private(100);
        uint256[] memory none = new uint256[](0);
        vm.prank(opener);
        vm.expectRevert(Shoal.BadInviteCount.selector);
        shoal.invitePrivately(id, none);
        uint256[] memory more = _codes(100);
        vm.prank(opener);
        shoal.invitePrivately(id, more);
        assertEq(shoal.roundOf(id).invitations, 200);
        assertEq(shoal.invitationsOf(id, 0, 500).length, 200);
    }

    function _termsOf() internal view returns (Shoal.Terms memory) {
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
            0,
            1,
            0
        );
    }

    function test_an_invitation_given_twice_or_empty_is_refused() public {
        uint256[] memory codes = _codes(2);
        codes[1] = codes[0];
        vm.prank(opener);
        vm.expectRevert();
        shoal.createRound(_termsOf(), new address[](0), codes);
        codes[1] = 0;
        vm.prank(opener);
        vm.expectRevert();
        shoal.createRound(_termsOf(), new address[](0), codes);
        // Given again later, in another call.
        uint256 id = _private(2);
        uint256[] memory again = shoal.invitationsOf(id, 0, 1);
        vm.prank(opener);
        vm.expectRevert();
        shoal.invitePrivately(id, again);
    }

    function test_the_least_number_of_wallets_counts_both_lists() public {
        address[] memory wallets = new address[](2);
        wallets[0] = alice;
        wallets[1] = bob;
        uint256[] memory two = _codes(2);
        vm.prank(opener);
        vm.expectRevert(Shoal.TooFewInvited.selector);
        shoal.createRound(_floorTerms(5), wallets, two);
        uint256[] memory three = _codes(3);
        vm.prank(opener);
        shoal.createRound(_floorTerms(5), wallets, three);
        vm.prank(opener);
        vm.expectRevert(Shoal.TooFewInvited.selector);
        shoal.createRound(_floorTerms(5), new address[](0), _codes(4));
    }

    function _floorTerms(uint32 minWallets) internal view returns (Shoal.Terms memory t) {
        t = _termsOf();
        t.maxPerWallet = 2;
        t.minWallets = minWallets;
    }

    // ------------------------------------------------------------ taking tickets

    function test_a_private_invitation_takes_tickets_from_any_wallet() public {
        uint256 id = _private(3);
        uint256[] memory c = _tickets(2);
        Shoal.Proof memory p = _proof(id, 11, alice, c);
        vm.expectEmit(true, true, true, true);
        emit Shoal.InvitationUsed(id, 11, alice);
        vm.prank(alice);
        shoal.buyTicketsInvited{value: 2 * SIZE}(id, c, p);
        assertEq(shoal.boughtBy(id, alice), 2);
        assertEq(shoal.roundOf(id).tickets, 2);
        assertEq(shoal.roundOf(id).wallets, 1);
        assertEq(shoal.invitationUsedBy(id, 11), alice);
        assertEq(shoal.payerOf(id, 0), alice);
    }

    function test_an_invitation_serves_one_wallet_only() public {
        uint256 id = _private(3);
        _take(id, 11, alice, 1);
        uint256[] memory c = _tickets(1);
        Shoal.Proof memory p = _proof(id, 11, bob, c);
        vm.prank(bob);
        vm.expectRevert(Shoal.InvitationAlreadyUsed.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
        assertEq(shoal.boughtBy(id, bob), 0);
    }

    function test_the_wallet_that_used_an_invitation_may_use_it_again_up_to_the_wallet_limit() public {
        uint256 id = _open(3, 0, new address[](0), _codes(3));
        _take(id, 11, alice, 1);
        _take(id, 11, alice, 2);
        assertEq(shoal.boughtBy(id, alice), 3);
        assertEq(shoal.roundOf(id).wallets, 1);
        uint256[] memory c = _tickets(1);
        Shoal.Proof memory p = _proof(id, 11, alice, c);
        vm.prank(alice);
        vm.expectRevert(Shoal.WalletLimit.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
    }

    function test_two_invitations_in_one_wallet_do_not_raise_its_limit() public {
        uint256 id = _open(2, 0, new address[](0), _codes(3));
        _take(id, 11, alice, 2);
        uint256[] memory c = _tickets(1);
        Shoal.Proof memory p = _proof(id, 12, alice, c);
        vm.prank(alice);
        vm.expectRevert(Shoal.WalletLimit.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
        assertEq(shoal.invitationUsedBy(id, 12), address(0), "a refused purchase uses no invitation");
    }

    function test_the_proof_names_the_wallet_that_pays() public {
        uint256 id = _private(3);
        uint256[] memory c = _tickets(1);
        // Made for alice, as bob would see it waiting to be mined.
        Shoal.Proof memory p = _proof(id, 11, alice, c);
        vm.prank(bob);
        vm.expectRevert(Shoal.WrongMessage.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
    }

    function test_the_proof_names_the_tickets_it_buys() public {
        uint256 id = _private(3);
        uint256[] memory c = _tickets(2);
        Shoal.Proof memory p = _proof(id, 11, alice, c);
        uint256[] memory other = _tickets(2);
        vm.prank(alice);
        vm.expectRevert(Shoal.WrongMessage.selector);
        shoal.buyTicketsInvited{value: 2 * SIZE}(id, other, p);
        uint256[] memory one = new uint256[](1);
        one[0] = c[0];
        vm.prank(alice);
        vm.expectRevert(Shoal.WrongMessage.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, one, p);
    }

    function test_an_invitation_for_one_round_is_none_in_another() public {
        uint256 id = _private(3);
        uint256 other = _private(3);
        uint256[] memory c = _tickets(1);
        Shoal.Proof memory p = _proof(other, 11, alice, c);
        vm.prank(alice);
        vm.expectRevert(Shoal.WrongScope.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
        assertTrue(shoal.invitationScope(id) != shoal.invitationScope(other));
        assertTrue(shoal.invitationScope(id) != shoal.spendScope(id, 0));
    }

    function test_a_tree_the_round_never_had_is_refused() public {
        uint256 id = _private(3);
        uint256[] memory c = _tickets(1);
        Shoal.Proof memory p = _proof(id, 11, alice, c);
        p.merkleTreeRoot += 1;
        vm.prank(alice);
        vm.expectRevert(Shoal.WrongRoot.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
        // The tree of the round's tickets is not the tree of its invitations.
        (p.merkleTreeRoot,,) = shoal.treeOf(id);
        vm.prank(alice);
        vm.expectRevert(Shoal.WrongRoot.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
    }

    function test_a_proof_made_before_more_invitations_were_added_stays_good() public {
        uint256 id = _private(3);
        uint256[] memory c = _tickets(1);
        Shoal.Proof memory p = _proof(id, 11, alice, c);
        uint256[] memory more = _codes(4);
        vm.prank(opener);
        shoal.invitePrivately(id, more);
        (uint256 root,,) = shoal.invitationTreeOf(id);
        assertTrue(root != p.merkleTreeRoot);
        vm.prank(alice);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
        assertEq(shoal.boughtBy(id, alice), 1);
    }

    function test_a_proof_the_verifier_refuses_buys_nothing() public {
        uint256 id = _private(3);
        uint256[] memory c = _tickets(1);
        Shoal.Proof memory p = _proof(id, 11, alice, c);
        verifier.setAnswer(false);
        vm.prank(alice);
        vm.expectRevert(Shoal.InvalidProof.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
    }

    function test_a_round_without_private_invitations_takes_none() public {
        uint256 id = _open(0, 0, new address[](0), new uint256[](0));
        uint256[] memory c = _tickets(1);
        Shoal.Proof memory p = _proof(id, 11, alice, c);
        vm.prank(alice);
        vm.expectRevert(Shoal.NotInvited.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
    }

    function test_an_invitation_buys_only_while_tickets_are_sold() public {
        uint256 id = _private(3);
        uint256[] memory c = _tickets(1);
        Shoal.Proof memory p = _proof(id, 11, alice, c);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
    }

    function test_a_purchase_with_an_invitation_pays_the_ticket_size() public {
        uint256 id = _private(3);
        uint256[] memory c = _tickets(2);
        Shoal.Proof memory p = _proof(id, 11, alice, c);
        vm.prank(alice);
        vm.expectRevert(Shoal.WrongValue.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
    }

    function test_wallets_by_address_and_by_invitation_fill_one_round() public {
        address[] memory wallets = new address[](1);
        wallets[0] = alice;
        uint256 id = _open(2, 3, wallets, _codes(2));
        uint256[] memory c = _tickets(1);
        vm.prank(alice);
        shoal.buyTickets{value: SIZE}(id, c);
        _take(id, 11, bob, 2);
        _take(id, 12, carol, 1);
        assertEq(shoal.roundOf(id).wallets, 3);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        assertEq(uint8(shoal.stateOf(id)), uint8(Shoal.State.Bought));
    }

    function test_a_failed_round_pays_back_the_wallet_that_used_the_invitation() public {
        uint256 id = _private(3);
        _take(id, 11, alice, 1);
        vm.warp(block.timestamp + 1 hours);
        uint256 before = alice.balance;
        shoal.refund(id, alice);
        assertEq(alice.balance - before, SIZE);
    }

    function test_what_a_hundred_invitations_cost() public {
        uint256[] memory codes = _codes(100);
        Shoal.Terms memory t = _termsOf();
        vm.prank(opener);
        uint256 gas = gasleft();
        shoal.createRound(t, new address[](0), codes);
        gas -= gasleft();
        emit log_named_uint("gas to open a round with 100 private invitations", gas);
        assertLt(gas, 12_000_000);
        // The cost of a hundred more barely grows with the size of the list.
        for (uint256 i; i < 9; ++i) {
            codes = _codes(100);
            vm.prank(opener);
            gas = gasleft();
            shoal.invitePrivately(1, codes);
            gas -= gasleft();
        }
        emit log_named_uint("gas to add 100 to a list of 900", gas);
        assertLt(gas, 12_000_000);
    }
}
