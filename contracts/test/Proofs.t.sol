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
            new address[](0)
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

        Shoal.Proof memory p = _prove("ticket-1", shoal.messageFor(1, fresh, relayer, fee, 0), shoal.spendScope(id), c);
        vm.prank(relayer);
        shoal.claim(id, p, fresh, relayer, fee, 0);
        assertEq(token.balanceOf(fresh), share - fee);
        assertEq(token.balanceOf(relayer), fee);

        // the same ticket again, even with a newly made proof for another address
        Shoal.Proof memory again =
            _prove("ticket-1", shoal.messageFor(1, alice, address(0), 0, 0), shoal.spendScope(id), c);
        assertEq(again.nullifier, p.nullifier);
        vm.expectRevert(Shoal.TicketAlreadySpent.selector);
        shoal.claim(id, again, alice, address(0), 0, 0);
    }

    function test_a_real_proof_claims_with_a_gift_for_the_new_address() public {
        (uint256 id, uint256[] memory c) = _round(3, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        uint256 share = shoal.roundOf(id).tokensPerTicket;
        uint256 fee = share / 20;
        uint256 gift = 0.0002 ether;
        Shoal.Proof memory p =
            _prove("ticket-0", shoal.messageFor(1, fresh, relayer, fee, gift), shoal.spendScope(id), c);
        vm.deal(relayer, 1 ether);
        vm.prank(relayer);
        shoal.claim{value: gift}(id, p, fresh, relayer, fee, gift);
        assertEq(fresh.balance, gift);
        assertEq(token.balanceOf(fresh), share - fee);
    }

    function test_a_real_proof_cannot_be_redirected_by_whoever_sends_it() public {
        (uint256 id, uint256[] memory c) = _round(3, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        Shoal.Proof memory p = _prove("ticket-2", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(id), c);
        // a thief rewrites the message to name itself: the proof no longer verifies
        address thief = makeAddr("thief");
        p.message = shoal.messageFor(1, thief, address(0), 0, 0);
        vm.expectRevert(Shoal.InvalidProof.selector);
        shoal.claim(id, p, thief, address(0), 0, 0);
    }

    function test_a_tampered_proof_is_refused() public {
        (uint256 id, uint256[] memory c) = _round(3, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        Shoal.Proof memory p = _prove("ticket-0", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(id), c);
        p.nullifier += 1; // a different nullifier would let one ticket claim twice
        vm.expectRevert(Shoal.InvalidProof.selector);
        shoal.claim(id, p, fresh, address(0), 0, 0);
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
            _prove("outsider", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(id), withOutsider);
        vm.expectRevert(Shoal.WrongRoot.selector);
        shoal.claim(id, p, fresh, address(0), 0, 0);
    }

    function test_a_proof_for_one_round_is_useless_in_another() public {
        (uint256 a, uint256[] memory c) = _round(3, 2);
        // a second round with the very same tickets, so the same tree
        uint256 b = shoal.createRound(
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
            new address[](0)
        );
        vm.prank(alice);
        shoal.buyTickets{value: 3 * SIZE}(b, c);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(a);
        shoal.execute(b);
        Shoal.Proof memory p = _prove("ticket-0", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(a), c);
        vm.expectRevert(Shoal.WrongScope.selector);
        shoal.claim(b, p, fresh, address(0), 0, 0);
        shoal.claim(a, p, fresh, address(0), 0, 0);
        // and the nullifiers of the two rounds differ, so the claims cannot be linked
        Shoal.Proof memory q = _prove("ticket-0", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(b), c);
        assertTrue(q.nullifier != p.nullifier);
        shoal.claim(b, q, fresh, address(0), 0, 0);
    }

    /// A failed round pays the wallet back with no proof at all, even with one
    /// ticket, and a real proof made for a claim takes nothing from it.
    function test_a_failed_round_pays_the_payer_back_without_a_proof() public {
        (uint256 id, uint256[] memory c) = _round(1, 2);
        vm.warp(block.timestamp + 1 hours);
        assertEq(uint8(shoal.stateOf(id)), uint8(Shoal.State.Failed));
        Shoal.Proof memory p = _prove("ticket-0", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(id), c);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.claim(id, p, fresh, address(0), 0, 0);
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
            _prove("ticket-3", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(id), c);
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
                shoal.spendScope(id),
                c
            );
            shoal.claim(id, p, to, address(0), 0, 0);
            assertEq(token.balanceOf(to), share);
        }
        assertEq(shoal.roundOf(id).spent, 7);
        assertLt(token.balanceOf(address(shoal)), 7);
    }
}
