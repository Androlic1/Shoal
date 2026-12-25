// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Shoal} from "../src/Shoal.sol";
import {IOpenFourRegistry, IOpenFourCore, IOpenFourVault} from "../src/interfaces/IOpenFour.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {SemaphoreVerifier} from "@semaphore-protocol/contracts/base/SemaphoreVerifier.sol";
import {ProofMaker} from "./Proofs.t.sol";

interface IERC20Like {
    function balanceOf(address) external view returns (uint256);
}

/// Shoal against the live OpenFour on BNB Chain, on a local copy of the chain.
/// Nothing is sent to the real network. Runs when BSC_RPC_URL is set:
///   BSC_RPC_URL=https://bsc-rpc.publicnode.com FORK_TOKEN=0x... forge test --match-contract ForkTest -vv
contract ForkTest is ProofMaker {
    /// The OpenFour Registry on BNB Chain, from OpenFour's integration guide.
    address constant REGISTRY = 0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94;

    Shoal shoal;
    address token;
    bool on;

    function setUp() public {
        string memory rpc = vm.envOr("BSC_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        on = true;
        vm.createSelectFork(rpc);
        // The token may be given as FORK_TOKEN or as TOKEN, the name the scripts use.
        token = vm.envOr("FORK_TOKEN", vm.envOr("TOKEN", address(0)));
        shoal = new Shoal(IOpenFourRegistry(REGISTRY), ISemaphoreVerifier(address(new SemaphoreVerifier())));
    }

    function test_fork_a_round_buys_a_live_openfour_token_and_pays_it_out_privately() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        assertEq(block.chainid, 56);
        address core = IOpenFourRegistry(REGISTRY).openFourCore();
        assertEq(shoal.registry().openFourCore(), core);

        uint256 size = 0.002 ether;
        uint256 n = 5;
        uint256 id = shoal.createRound(
            Shoal.Terms(
                token,
                size,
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
            ),
            new address[](0),
            new uint256[](0)
        );

        uint256[] memory c = _commitments(_seeds(n));
        address payer = makeAddr("payer");
        vm.deal(payer, 1 ether);
        vm.prank(payer);
        shoal.buyTickets{value: n * size}(id, c);

        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);

        Shoal.Round memory r = shoal.roundOf(id);
        assertTrue(r.bought);
        assertGt(r.tokensPerTicket, 0);
        uint256 held = IERC20Like(token).balanceOf(address(shoal));
        assertGe(held, r.tokensPerTicket * n);
        assertGe(address(shoal).balance, r.backPerTicket * n);
        emit log_named_uint("tokens per ticket", r.tokensPerTicket);
        emit log_named_uint("native back per ticket", r.backPerTicket);

        address relayer = makeAddr("relayer");
        uint256 fee = r.tokensPerTicket / 100;
        for (uint256 i; i < n; ++i) {
            address to = address(uint160(0xF00D00 + i));
            Shoal.Proof memory p = _prove(
                string.concat("ticket-", vm.toString(i)),
                shoal.messageFor(1, to, relayer, fee, 0),
                shoal.spendScope(id, 0),
                c
            );
            vm.prank(relayer);
            shoal.claim(id, 0, p, to, relayer, fee, 0);
            assertEq(IERC20Like(token).balanceOf(to), r.tokensPerTicket - fee);
            assertEq(to.balance, r.backPerTicket);
        }
        assertEq(IERC20Like(token).balanceOf(relayer), fee * n);
        assertLt(IERC20Like(token).balanceOf(address(shoal)), n);
    }

    function test_fork_a_round_whose_price_limit_cannot_be_met_pays_back() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        uint256 size = 0.002 ether;
        // a limit no market will meet
        uint256 id = shoal.createRound(
            Shoal.Terms(
                token,
                size,
                type(uint128).max,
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
        uint256[] memory c = _commitments(_seeds(2));
        address payer = makeAddr("payer");
        vm.deal(payer, 1 ether);
        vm.prank(payer);
        shoal.buyTickets{value: 2 * size}(id, c);
        vm.warp(shoal.roundOf(id).commitEnd);
        vm.expectRevert();
        shoal.execute(id);
        vm.warp(shoal.roundOf(id).executeEnd);
        uint256 before = payer.balance;
        shoal.refund(id, payer);
        assertEq(payer.balance, before + 2 * size);
        assertEq(shoal.boughtBy(id, payer), 0);
    }

    /// The two optional terms against the live OpenFour: only invited wallets
    /// buy, and no share leaves before the round's claim delay has passed.
    function test_fork_an_invited_round_with_a_claim_delay_buys_and_pays_after_the_wait() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        uint256 size = 0.002 ether;
        address a = makeAddr("invited-a");
        address b = makeAddr("invited-b");
        address stranger = makeAddr("stranger");
        vm.deal(a, 1 ether);
        vm.deal(b, 1 ether);
        vm.deal(stranger, 1 ether);
        address[] memory list = new address[](1);
        list[0] = a;
        uint256 start = vm.getBlockTimestamp();
        uint256 id = shoal.createRound(
            Shoal.Terms(
                token, size, 1, 2, 100, uint64(start + 1 hours), uint64(start + 2 hours), 0, 0, address(0), 1 days, 1, 0
            ),
            list,
            new uint256[](0)
        );
        assertEq(shoal.invitedCount(id), 1);

        uint256[] memory c = _commitments(_seeds(3));
        uint256[] memory two = new uint256[](2);
        two[0] = c[0];
        two[1] = c[1];
        uint256[] memory one = new uint256[](1);
        one[0] = c[2];
        vm.prank(a);
        shoal.buyTickets{value: 2 * size}(id, two);
        vm.prank(stranger);
        vm.expectRevert(Shoal.NotInvited.selector);
        shoal.buyTickets{value: size}(id, one);
        vm.prank(b);
        vm.expectRevert(Shoal.NotInvited.selector);
        shoal.buyTickets{value: size}(id, one);
        list[0] = b;
        shoal.invite(id, list);
        vm.prank(b);
        shoal.buyTickets{value: size}(id, one);
        assertEq(address(shoal).balance, 3 * size);

        vm.warp(start + 1 hours);
        shoal.execute(id);
        Shoal.Round memory r = shoal.roundOf(id);
        assertTrue(r.bought);
        uint256 openAt = shoal.claimsOpenAt(id);
        assertEq(openAt, start + 1 hours + 1 days);

        address to = makeAddr("fresh");
        Shoal.Proof memory p = _prove("ticket-0", shoal.messageFor(1, to, address(0), 0, 0), shoal.spendScope(id, 0), c);
        vm.expectRevert(abi.encodeWithSelector(Shoal.ClaimsNotOpen.selector, openAt));
        shoal.claim(id, 0, p, to, address(0), 0, 0);
        vm.warp(openAt - 1);
        vm.expectRevert(abi.encodeWithSelector(Shoal.ClaimsNotOpen.selector, openAt));
        shoal.claim(id, 0, p, to, address(0), 0, 0);
        vm.warp(openAt);
        shoal.claim(id, 0, p, to, address(0), 0, 0);
        assertEq(IERC20Like(token).balanceOf(to), r.tokensPerTicket);
        assertEq(to.balance, r.backPerTicket);
    }

    function test_fork_a_token_openfour_does_not_know_is_refused() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        address wbnb = IOpenFourCore(IOpenFourRegistry(REGISTRY).openFourCore()).wrappedNative();
        vm.expectRevert(Shoal.NotAnOpenFourToken.selector);
        shoal.createRound(
            Shoal.Terms(
                wbnb,
                1,
                1,
                2,
                10,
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
    }
}
