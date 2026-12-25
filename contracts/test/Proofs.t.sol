// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Shoal} from "../src/Shoal.sol";
import {IOpenFourRegistry} from "../src/interfaces/IOpenFour.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {SemaphoreVerifier} from "@semaphore-protocol/contracts/base/SemaphoreVerifier.sol";
import {MockCore, MockRegistry, MockToken} from "./mocks/Mocks.sol";

/// Makes real Semaphore proofs (through node, see ffi/prove.mjs) and checks
/// them with the real Semaphore verifier.
abstract contract ProofMaker is Test {
    function _commitments(string[] memory seeds) internal returns (uint256[] memory) {
        string[] memory cmd = new string[](3 + seeds.length);
        cmd[0] = "node";
        cmd[1] = "contracts/test/ffi/prove.mjs";
        cmd[2] = "commit";
        for (uint256 i; i < seeds.length; ++i) {
            cmd[3 + i] = seeds[i];
        }
        return abi.decode(vm.ffi(cmd), (uint256[]));
    }

    function _prove(string memory seed, uint256 message, uint256 scope, uint256[] memory commitments)
        internal
        returns (Shoal.Proof memory p)
    {
        string[] memory cmd = new string[](6 + commitments.length);
        cmd[0] = "node";
        cmd[1] = "contracts/test/ffi/prove.mjs";
        cmd[2] = "prove";
        cmd[3] = seed;
        cmd[4] = vm.toString(message);
        cmd[5] = vm.toString(scope);
        for (uint256 i; i < commitments.length; ++i) {
            cmd[6 + i] = vm.toString(commitments[i]);
        }
        (p.merkleTreeDepth, p.merkleTreeRoot, p.nullifier, p.message, p.scope, p.points) =
            abi.decode(vm.ffi(cmd), (uint256, uint256, uint256, uint256, uint256, uint256[8]));
    }

    function _seeds(uint256 n) internal pure returns (string[] memory s) {
        s = new string[](n);
        for (uint256 i; i < n; ++i) {
            s[i] = string.concat("ticket-", vm.toString(i));
        }
    }
}

contract ProofsTest is ProofMaker {
    Shoal shoal;
    MockCore core;
    MockToken token;

    address alice = makeAddr("alice");
    address fresh = makeAddr("fresh");
    address relayer = makeAddr("relayer");
    uint256 constant SIZE = 0.01 ether;

    function setUp() public {
        core = new MockCore();
        token = core.token();
        shoal = new Shoal(
            IOpenFourRegistry(address(new MockRegistry(address(core)))),
            ISemaphoreVerifier(address(new SemaphoreVerifier()))
        );
        vm.deal(alice, 100 ether);
    }

    function _round(uint256 n, uint32 minT) internal returns (uint256 id, uint256[] memory c) {
        id = shoal.createRound(
            Shoal.Terms(
                address(token),
                SIZE,
                1e18,
                minT,
                100,
                uint64(block.timestamp + 1 hours),
                uint64(block.timestamp + 2 hours),
                0,
                0,
                address(0),
                0,
                1,
                0
            ),
            new address[](0),
            new uint256[](0)
        );
        c = _commitments(_seeds(n));
        vm.prank(alice);
        shoal.buyTickets{value: n * SIZE}(id, c);
    }

    function test_the_tree_on_chain_is_the_tree_the_library_builds() public {
        (uint256 id, uint256[] memory c) = _round(5, 2);
        Shoal.Proof memory p = _prove("ticket-0", 1, 2, c);
        (uint256 root, uint256 depth, uint256 size) = shoal.treeOf(id);
        assertEq(p.merkleTreeRoot, root);
        assertEq(p.merkleTreeDepth, depth);
        assertEq(size, 6);
    }

    function test_a_real_proof_claims_and_a_second_claim_is_refused() public {
        (uint256 id, uint256[] memory c) = _round(3, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        uint256 share = shoal.roundOf(id).tokensPerTicket;
        uint256 fee = share / 100;

        Shoal.Proof memory p =
            _prove("ticket-1", shoal.messageFor(1, fresh, relayer, fee, 0), shoal.spendScope(id, 0), c);
        vm.prank(relayer);
        shoal.claim(id, 0, p, fresh, relayer, fee, 0);
        assertEq(token.balanceOf(fresh), share - fee);
        assertEq(token.balanceOf(relayer), fee);

        // the same ticket again, even with a newly made proof for another address
        Shoal.Proof memory again =
            _prove("ticket-1", shoal.messageFor(1, alice, address(0), 0, 0), shoal.spendScope(id, 0), c);
        assertEq(again.nullifier, p.nullifier);
        vm.expectRevert(Shoal.TicketAlreadySpent.selector);
        shoal.claim(id, 0, again, alice, address(0), 0, 0);
    }

    function test_a_real_proof_claims_with_a_gift_for_the_new_address() public {
        (uint256 id, uint256[] memory c) = _round(3, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        uint256 share = shoal.roundOf(id).tokensPerTicket;
        uint256 fee = share / 20;
        uint256 gift = 0.0002 ether;
        Shoal.Proof memory p =
            _prove("ticket-0", shoal.messageFor(1, fresh, relayer, fee, gift), shoal.spendScope(id, 0), c);
        vm.deal(relayer, 1 ether);
        vm.prank(relayer);
        shoal.claim{value: gift}(id, 0, p, fresh, relayer, fee, gift);
        assertEq(fresh.balance, gift);
        assertEq(token.balanceOf(fresh), share - fee);
    }

    function test_a_real_proof_cannot_be_redirected_by_whoever_sends_it() public {
        (uint256 id, uint256[] memory c) = _round(3, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        Shoal.Proof memory p =
            _prove("ticket-2", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(id, 0), c);
        // a thief rewrites the message to name itself: the proof no longer verifies
        address thief = makeAddr("thief");
        p.message = shoal.messageFor(1, thief, address(0), 0, 0);
        vm.expectRevert(Shoal.InvalidProof.selector);
        shoal.claim(id, 0, p, thief, address(0), 0, 0);
    }

    function test_a_tampered_proof_is_refused() public {
        (uint256 id, uint256[] memory c) = _round(3, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        Shoal.Proof memory p =
            _prove("ticket-0", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(id, 0), c);
        p.nullifier += 1; // a different nullifier would let one ticket claim twice
        vm.expectRevert(Shoal.InvalidProof.selector);
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
    }

    function test_someone_with_no_ticket_cannot_claim() public {
        (uint256 id, uint256[] memory c) = _round(3, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        // The outsider proves membership in a tree that also holds its own leaf.
        string[] memory s = new string[](1);
        s[0] = "outsider";
        uint256[] memory withOutsider = new uint256[](4);
        for (uint256 i; i < 3; ++i) {
            withOutsider[i] = c[i];
        }
        withOutsider[3] = _commitments(s)[0];
        Shoal.Proof memory p =
            _prove("outsider", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(id, 0), withOutsider);
        vm.expectRevert(Shoal.WrongRoot.selector);
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
    }

    function test_a_proof_for_one_round_is_useless_in_another() public {
        (uint256 a, uint256[] memory c) = _round(3, 2);
        // a second round with the very same tickets, so the same tree
        uint256 b = shoal.createRound(
            Shoal.Terms(
                address(token),
                SIZE,
                1e18,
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
            ),
            new address[](0),
            new uint256[](0)
        );
        vm.prank(alice);
        shoal.buyTickets{value: 3 * SIZE}(b, c);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(a);
        shoal.execute(b);
        Shoal.Proof memory p =
            _prove("ticket-0", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(a, 0), c);
        vm.expectRevert(Shoal.WrongScope.selector);
        shoal.claim(b, 0, p, fresh, address(0), 0, 0);
        shoal.claim(a, 0, p, fresh, address(0), 0, 0);
        // and the nullifiers of the two rounds differ, so the claims cannot be linked
        Shoal.Proof memory q =
            _prove("ticket-0", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(b, 0), c);
        assertTrue(q.nullifier != p.nullifier);
        shoal.claim(b, 0, q, fresh, address(0), 0, 0);
    }

    /// A failed round pays the wallet back with no proof at all, even with one
    /// ticket, and a real proof made for a claim takes nothing from it.
    function test_a_failed_round_pays_the_payer_back_without_a_proof() public {
        (uint256 id, uint256[] memory c) = _round(1, 2);
        vm.warp(block.timestamp + 1 hours);
        assertEq(uint8(shoal.stateOf(id)), uint8(Shoal.State.Failed));
        Shoal.Proof memory p =
            _prove("ticket-0", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(id, 0), c);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        uint256 before = alice.balance;
        vm.prank(fresh);
        shoal.refund(id, alice);
        assertEq(alice.balance, before + SIZE);
        assertEq(fresh.balance, 0);
        assertEq(address(shoal).balance, 0);
    }

    function test_a_backer_proof_verifies_and_gives_away_nothing_about_the_claim() public {
        (uint256 id, uint256[] memory c) = _round(4, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        uint256 scope = uint256(keccak256("a community"));
        Shoal.Proof memory pass = _prove("ticket-3", uint256(uint160(fresh)), scope, c);
        assertTrue(shoal.isBacker(id, pass));
        Shoal.Proof memory spend =
            _prove("ticket-3", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(id, 0), c);
        assertTrue(pass.nullifier != spend.nullifier);
        // a spend proof is not accepted as a pass
        assertFalse(shoal.isBacker(id, spend));
        // an altered pass is not accepted
        pass.message += 1;
        assertFalse(shoal.isBacker(id, pass));
    }

    function test_every_ticket_of_a_round_claims_once() public {
        (uint256 id, uint256[] memory c) = _round(7, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        uint256 share = shoal.roundOf(id).tokensPerTicket;
        for (uint256 i; i < 7; ++i) {
            address to = address(uint160(0xA000 + i));
            Shoal.Proof memory p = _prove(
                string.concat("ticket-", vm.toString(i)),
                shoal.messageFor(1, to, address(0), 0, 0),
                shoal.spendScope(id, 0),
                c
            );
            shoal.claim(id, 0, p, to, address(0), 0, 0);
            assertEq(token.balanceOf(to), share);
        }
        assertEq(shoal.roundOf(id).spent, 7);
        assertLt(token.balanceOf(address(shoal)), 7);
    }

    // ------------------------------------------------------- shares in parts

    function _terms(uint8 parts, uint32 interval) internal view returns (Shoal.Terms memory) {
        return Shoal.Terms(
            address(token),
            SIZE,
            1e18,
            2,
            100,
            uint64(block.timestamp + 1 hours),
            uint64(block.timestamp + 2 hours),
            0,
            0,
            address(0),
            0,
            parts,
            interval
        );
    }

    /// One ticket, three parts, three proofs: each carries a mark of its own,
    /// each pays its part to an address of its own, and none can be used twice
    /// or for another part.
    function test_real_proofs_claim_the_parts_of_one_ticket_to_different_addresses() public {
        uint256 id = shoal.createRound(_terms(3, 1 days), new address[](0), new uint256[](0));
        uint256[] memory c = _commitments(_seeds(4));
        vm.prank(alice);
        shoal.buyTickets{value: 4 * SIZE}(id, c);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        vm.warp(block.timestamp + 2 days);
        uint256 share = shoal.roundOf(id).tokensPerTicket;

        uint256[3] memory marks;
        uint256 paid;
        for (uint8 part; part < 3; ++part) {
            address to = address(uint160(0xB000 + part));
            Shoal.Proof memory p =
                _prove("ticket-2", shoal.messageFor(1, to, address(0), 0, 0), shoal.spendScope(id, part), c);
            marks[part] = p.nullifier;
            // The proof for this part is refused for the next one.
            vm.expectRevert(Shoal.WrongScope.selector);
            shoal.claim(id, (part + 1) % 3, p, to, address(0), 0, 0);
            shoal.claim(id, part, p, to, address(0), 0, 0);
            (uint256 tokens,) = shoal.partShare(id, part);
            assertEq(token.balanceOf(to), tokens);
            paid += tokens;
            vm.expectRevert(Shoal.TicketAlreadySpent.selector);
            shoal.claim(id, part, p, to, address(0), 0, 0);
        }
        assertEq(paid, share, "the three parts are the whole share");
        assertTrue(marks[0] != marks[1] && marks[1] != marks[2] && marks[0] != marks[2]);
    }

    /// A proof whose scope was changed after it was made does not verify, so
    /// one part's proof cannot be relabelled for another part.
    function test_a_proof_relabelled_for_another_part_does_not_verify() public {
        uint256 id = shoal.createRound(_terms(2, 1 days), new address[](0), new uint256[](0));
        uint256[] memory c = _commitments(_seeds(3));
        vm.prank(alice);
        shoal.buyTickets{value: 3 * SIZE}(id, c);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        vm.warp(block.timestamp + 1 days);
        Shoal.Proof memory p =
            _prove("ticket-0", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(id, 0), c);
        p.scope = shoal.spendScope(id, 1);
        vm.expectRevert(Shoal.InvalidProof.selector);
        shoal.claim(id, 1, p, fresh, address(0), 0, 0);
    }

    // --------------------------------------------------- private invitations

    function _inviteSeeds(uint256 n) internal pure returns (string[] memory s) {
        s = new string[](n);
        for (uint256 i; i < n; ++i) {
            s[i] = string.concat("invitation-", vm.toString(i));
        }
    }

    /// The tree a proof is made against: the empty first leaf is put in front by the prover.
    function test_a_real_invitation_takes_tickets_and_cannot_be_lifted() public {
        uint256[] memory codes = _commitments(_inviteSeeds(4));
        uint256 id = shoal.createRound(_terms(1, 0), new address[](0), codes);
        (uint256 root, uint256 depth,) = shoal.invitationTreeOf(id);
        uint256[] memory c = _commitments(_seeds(2));

        Shoal.Proof memory p =
            _prove("invitation-1", shoal.invitationMessage(alice, c), shoal.invitationScope(id), codes);
        assertEq(p.merkleTreeRoot, root, "the tree on chain is the tree of the published invitations");
        assertEq(p.merkleTreeDepth, depth);

        // Another wallet that saw the proof cannot use it, for these tickets or for its own.
        vm.deal(fresh, 1 ether);
        vm.prank(fresh);
        vm.expectRevert(Shoal.WrongMessage.selector);
        shoal.buyTicketsInvited{value: 2 * SIZE}(id, c, p);
        Shoal.Proof memory forged = p;
        uint256 kept = p.message;
        forged.message = shoal.invitationMessage(fresh, c);
        vm.prank(fresh);
        vm.expectRevert(Shoal.InvalidProof.selector);
        shoal.buyTicketsInvited{value: 2 * SIZE}(id, c, forged);
        p.message = kept;

        vm.prank(alice);
        shoal.buyTicketsInvited{value: 2 * SIZE}(id, c, p);
        assertEq(shoal.boughtBy(id, alice), 2);
        assertEq(shoal.invitationUsedBy(id, p.nullifier), alice);

        // The same invitation from another wallet: a new proof, the same mark, refused.
        uint256[] memory d = _commitments(_inviteSeeds(1));
        Shoal.Proof memory again =
            _prove("invitation-1", shoal.invitationMessage(fresh, d), shoal.invitationScope(id), codes);
        assertEq(again.nullifier, p.nullifier);
        vm.prank(fresh);
        vm.expectRevert(Shoal.InvitationAlreadyUsed.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, d, again);

        // Another invitation carries another mark, and nothing on chain says which invitation either was.
        Shoal.Proof memory other =
            _prove("invitation-3", shoal.invitationMessage(fresh, d), shoal.invitationScope(id), codes);
        assertTrue(other.nullifier != p.nullifier);
        vm.prank(fresh);
        shoal.buyTicketsInvited{value: SIZE}(id, d, other);
        assertEq(shoal.roundOf(id).wallets, 2);
    }

    /// Someone who holds no invitation cannot make a proof the round accepts:
    /// a proof against a tree of their own names a root the round never had.
    function test_a_key_that_was_not_invited_takes_nothing() public {
        uint256[] memory codes = _commitments(_inviteSeeds(3));
        uint256 id = shoal.createRound(_terms(1, 0), new address[](0), codes);
        uint256[] memory c = _commitments(_seeds(1));
        uint256[] memory own = _commitments(_seeds(3));
        Shoal.Proof memory p = _prove("ticket-0", shoal.invitationMessage(alice, c), shoal.invitationScope(id), own);
        vm.prank(alice);
        vm.expectRevert(Shoal.WrongRoot.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
        // Naming the round's own tree instead makes the proof false.
        (p.merkleTreeRoot,,) = shoal.invitationTreeOf(id);
        vm.prank(alice);
        vm.expectRevert(Shoal.InvalidProof.selector);
        shoal.buyTicketsInvited{value: SIZE}(id, c, p);
    }
}
