// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Shoal} from "../src/Shoal.sol";
import {IOpenFourRegistry} from "../src/interfaces/IOpenFour.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {MockCore, MockRegistry, MockToken, MockVerifier, Refuser} from "./mocks/Mocks.sol";

/// Shoal's own rules, with stand-ins for OpenFour and for the proof verifier.
/// Real proofs are checked in Proofs.t.sol, the real OpenFour in Fork.t.sol.
contract ShoalTest is Test {
    Shoal shoal;
    MockCore core;
    MockToken token;
    MockVerifier verifier;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address fresh = makeAddr("fresh");
    address relayer = makeAddr("relayer");

    uint256 constant SIZE = 0.01 ether;
    uint256 constant MIN_OUT = 5_000e18; // per ticket; the mock sells 10,000 per ticket
    uint256 nextCommitment = 1000;

    function setUp() public {
        core = new MockCore();
        token = core.token();
        verifier = new MockVerifier();
        shoal = new Shoal(
            IOpenFourRegistry(address(new MockRegistry(address(core)))), ISemaphoreVerifier(address(verifier))
        );
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);
    }

    // ---------------------------------------------------------------- helpers

    function _create(uint32 minT, uint32 maxT) internal returns (uint256) {
        return shoal.createRound(
            Shoal.Terms(
                address(token),
                SIZE,
                MIN_OUT,
                minT,
                maxT,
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

    function _buy(address who, uint256 id, uint256 n) internal {
        uint256[] memory c = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            c[i] = nextCommitment++;
        }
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

    function _claimMsg(address to, address rel, uint256 fee) internal view returns (uint256) {
        return shoal.messageFor(1, to, rel, fee, 0);
    }

    function _bought(uint256 n) internal returns (uint256 id) {
        id = _create(2, 100);
        _buy(alice, id, n);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
    }

    // ------------------------------------------------------------- createRound

    function test_create_records_the_round() public {
        uint256 id = _create(2, 100);
        assertEq(id, 1);
        Shoal.Round memory r = shoal.roundOf(id);
        assertEq(r.token, address(token));
        assertEq(r.core, address(core));
        assertEq(r.creator, address(this));
        assertEq(r.ticketSize, SIZE);
        assertEq(uint8(shoal.stateOf(id)), uint8(Shoal.State.Open));
        (, uint256 depth, uint256 size) = shoal.treeOf(id);
        assertEq(size, 1); // the empty first leaf
        assertEq(depth, 0);
    }

    function test_create_refuses_a_token_openfour_does_not_know() public {
        core.setExists(false);
        vm.expectRevert(Shoal.NotAnOpenFourToken.selector);
        _create(2, 100);
    }

    // ------------------------------------------- rounds paid in a quote asset

    /// A token priced in another asset, as Stock Meme tokens are: tickets, the
    /// buy, what is left over and refunds are all in that asset.
    function _quoted() internal returns (MockToken usd) {
        usd = new MockToken();
        core.setQuote(address(usd));
        usd.mint(alice, 1_000 ether);
        usd.mint(bob, 1_000 ether);
        vm.prank(alice);
        usd.approve(address(shoal), type(uint256).max);
        vm.prank(bob);
        usd.approve(address(shoal), type(uint256).max);
    }

    function _buyQuoted(address who, uint256 id, uint256 n) internal {
        uint256[] memory c = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            c[i] = nextCommitment++;
        }
        vm.prank(who);
        shoal.buyTickets(id, c);
    }

    function test_quoted_round_takes_tickets_in_the_quote_asset() public {
        MockToken usd = _quoted();
        uint256 id = _create(2, 100);
        assertEq(shoal.roundOf(id).quote, address(usd));
        _buyQuoted(alice, id, 3);
        assertEq(usd.balanceOf(address(shoal)), 3 * SIZE);
        assertEq(usd.balanceOf(alice), 1_000 ether - 3 * SIZE);

        // Native coin is refused for such a ticket.
        uint256[] memory c = new uint256[](1);
        c[0] = nextCommitment++;
        vm.prank(alice);
        vm.expectRevert(Shoal.WrongValue.selector);
        shoal.buyTickets{value: SIZE}(id, c);
    }

    function test_quoted_round_buys_and_pays_out_with_what_was_left() public {
        MockToken usd = _quoted();
        // The stock runs out before the pot does, so part of it is left over.
        core.setStock(25_000e18);
        uint256 id = _create(2, 100);
        _buyQuoted(alice, id, 3);
        _buyQuoted(bob, id, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);

        Shoal.Round memory r = shoal.roundOf(id);
        assertTrue(r.bought);
        assertEq(r.tokensPerTicket, 5_000e18);
        assertEq(r.backPerTicket, SIZE / 2);
        assertEq(usd.allowance(address(shoal), address(core)), 0);
        assertEq(usd.balanceOf(address(shoal)), 5 * r.backPerTicket);

        uint256 fee = r.tokensPerTicket / 100;
        vm.deal(relayer, 1 ether);
        vm.prank(relayer);
        shoal.claim{value: 0.001 ether}(
            id,
            0,
            _proof(id, 1, shoal.messageFor(1, fresh, relayer, fee, 0.001 ether)),
            fresh,
            relayer,
            fee,
            0.001 ether
        );
        assertEq(token.balanceOf(fresh), r.tokensPerTicket - fee);
        assertEq(token.balanceOf(relayer), fee);
        assertEq(usd.balanceOf(fresh), r.backPerTicket);
        assertEq(fresh.balance, 0.001 ether);

        for (uint256 n = 2; n <= 5; ++n) {
            shoal.claim(id, 0, _proof(id, n, _claimMsg(fresh, address(0), 0)), fresh, address(0), 0, 0);
        }
        assertEq(usd.balanceOf(address(shoal)), 0);
        assertEq(token.balanceOf(address(shoal)), 0);
    }

    function test_quoted_round_that_fails_pays_back_in_the_quote_asset() public {
        MockToken usd = _quoted();
        uint256 id = _create(5, 100);
        _buyQuoted(alice, id, 2);
        vm.warp(block.timestamp + 1 hours);
        uint256 before = usd.balanceOf(alice);
        shoal.refund(id, alice);
        assertEq(usd.balanceOf(alice), before + 2 * SIZE);
        assertEq(usd.balanceOf(address(shoal)), 0);
    }

    function test_quoted_round_with_nothing_left_and_no_fee_makes_no_empty_transfer() public {
        MockToken usd = _quoted();
        uint256 id = _create(2, 100);
        _buyQuoted(alice, id, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        assertEq(shoal.roundOf(id).backPerTicket, 0);
        shoal.claim(id, 0, _proof(id, 1, _claimMsg(fresh, address(0), 0)), fresh, address(0), 0, 0);
        assertEq(token.balanceOf(fresh), 10_000e18);
        assertEq(usd.balanceOf(fresh), 0);

        uint256 failing = shoal.createRound(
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
                0,
                1,
                0
            ),
            new address[](0),
            new uint256[](0)
        );
        _buyQuoted(alice, failing, 1);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        uint256 before = usd.balanceOf(alice);
        shoal.refund(failing, alice);
        assertEq(usd.balanceOf(alice), before + SIZE);
    }

    function test_quoted_round_refuses_an_asset_that_delivers_less() public {
        MockToken usd = _quoted();
        uint256 id = _create(2, 100);
        usd.setTax(100);
        uint256[] memory c = new uint256[](1);
        c[0] = nextCommitment++;
        vm.prank(alice);
        vm.expectRevert(Shoal.TransferFailed.selector);
        shoal.buyTickets(id, c);
    }

    function test_native_and_quoted_rounds_do_not_touch_each_other() public {
        uint256 nativeId = _create(2, 100);
        _buy(alice, nativeId, 4);
        MockToken usd = _quoted();
        uint256 quotedId = _create(2, 100);
        _buyQuoted(bob, quotedId, 3);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(quotedId);
        assertEq(address(shoal).balance, 4 * SIZE);
        assertEq(usd.balanceOf(address(shoal)), 0);
        core.setQuote(core.wrappedNative());
        shoal.execute(nativeId);
        assertEq(address(shoal).balance, 0);
        assertEq(token.balanceOf(address(shoal)), 7 * 10_000e18);
    }

    function test_coin_arriving_during_the_buy_goes_to_the_tickets() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 2);
        // More than the whole pot comes back during the buy.
        core.setBonus{value: 1 ether}(1 ether);
        vm.warp(vm.getBlockTimestamp() + 1 hours);
        shoal.execute(id);
        Shoal.Round memory r = shoal.roundOf(id);
        assertTrue(r.bought);
        assertEq(r.backPerTicket, 0.5 ether);
        shoal.claim(id, 0, _proof(id, 1, _claimMsg(fresh, address(0), 0)), fresh, address(0), 0, 0);
        assertEq(fresh.balance, 0.5 ether);
    }

    // ------------------------------------------------------ per-wallet limit

    function test_wallet_limit_caps_what_one_wallet_buys() public {
        uint256 id = shoal.createRound(
            Shoal.Terms(
                address(token),
                SIZE,
                MIN_OUT,
                2,
                100,
                uint64(block.timestamp + 1 hours),
                uint64(block.timestamp + 2 hours),
                3,
                0,
                address(0),
                0,
                1,
                0
            ),
            new address[](0),
            new uint256[](0)
        );
        assertEq(shoal.roundOf(id).maxPerWallet, 3);
        _buy(alice, id, 2);
        assertEq(shoal.boughtBy(id, alice), 2);
        uint256[] memory c = new uint256[](2);
        c[0] = nextCommitment++;
        c[1] = nextCommitment++;
        vm.prank(alice);
        vm.expectRevert(Shoal.WalletLimit.selector);
        shoal.buyTickets{value: 2 * SIZE}(id, c);
        _buy(alice, id, 1);
        _buy(bob, id, 3);
        assertEq(shoal.roundOf(id).tickets, 6);
    }

    function _createWithWallets(uint32 minT, uint32 perWallet, uint32 minWallets) internal returns (uint256) {
        return shoal.createRound(
            Shoal.Terms(
                address(token),
                SIZE,
                MIN_OUT,
                minT,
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
            new address[](0),
            new uint256[](0)
        );
    }

    function test_too_few_wallets_fails_the_round_and_pays_back() public {
        uint256 id = _createWithWallets(2, 10, 3);
        assertEq(shoal.roundOf(id).minWallets, 3);
        // Plenty of tickets, but from two wallets only.
        _buy(alice, id, 10);
        _buy(bob, id, 10);
        assertEq(shoal.roundOf(id).wallets, 2);
        vm.warp(block.timestamp + 1 hours);
        assertEq(uint256(shoal.stateOf(id)), uint256(Shoal.State.Failed));
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.execute(id);
        // Every ticket is paid back in full, to the wallet that bought it.
        uint256 before = alice.balance;
        shoal.refund(id, alice);
        assertEq(alice.balance, before + 10 * SIZE);
        shoal.refund(id, bob);
        assertEq(address(shoal).balance, 0);
    }

    function test_enough_wallets_lets_the_buy_through() public {
        uint256 id = _createWithWallets(2, 10, 3);
        _buy(alice, id, 1);
        _buy(bob, id, 1);
        _buy(alice, id, 1);
        address carol = makeAddr("carol");
        vm.deal(carol, 1 ether);
        _buy(carol, id, 1);
        assertEq(shoal.roundOf(id).wallets, 3);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        assertTrue(shoal.roundOf(id).bought);
    }

    function test_a_wallet_is_counted_once_however_often_it_buys() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 3);
        _buy(alice, id, 4);
        _buy(bob, id, 1);
        assertEq(shoal.roundOf(id).wallets, 2);
        assertEq(shoal.boughtBy(id, alice), 7);
    }

    /// Without this rule one wallet could take every ticket, fail the round and be paid back in full.
    function test_a_wallet_floor_needs_a_cap_that_fewer_wallets_cannot_fill() public {
        uint64 t = uint64(block.timestamp);
        // No cap at all.
        vm.expectRevert(Shoal.BadTicketCount.selector);
        shoal.createRound(
            Shoal.Terms(address(token), SIZE, MIN_OUT, 2, 20, t + 1 hours, t + 2 hours, 0, 5, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        // A cap of 5 lets four wallets take all 20 tickets.
        vm.expectRevert(Shoal.BadTicketCount.selector);
        shoal.createRound(
            Shoal.Terms(address(token), SIZE, MIN_OUT, 2, 20, t + 1 hours, t + 2 hours, 5, 5, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        // More wallets than tickets.
        vm.expectRevert(Shoal.BadTicketCount.selector);
        shoal.createRound(
            Shoal.Terms(address(token), SIZE, MIN_OUT, 2, 10, t + 1 hours, t + 2 hours, 1, 11, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        // A cap of 4 leaves room: four wallets take 16 at most.
        uint256 id = shoal.createRound(
            Shoal.Terms(address(token), SIZE, MIN_OUT, 2, 20, t + 1 hours, t + 2 hours, 4, 5, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        // So filling the round takes five wallets, and then the buy is made.
        for (uint256 i; i < 5; ++i) {
            address w = address(uint160(0xF00D + i));
            vm.deal(w, 1 ether);
            _buy(w, id, 4);
        }
        vm.warp(t + 1 hours);
        shoal.execute(id);
        assertTrue(shoal.roundOf(id).bought);
    }

    // ------------------------------------------------------------- the runner

    function _createWithRunner(address runner) internal returns (uint256) {
        return shoal.createRound(
            Shoal.Terms(
                address(token),
                SIZE,
                MIN_OUT,
                2,
                100,
                uint64(block.timestamp + 1 hours),
                uint64(block.timestamp + 2 hours),
                0,
                0,
                runner,
                0,
                1,
                0
            ),
            new address[](0),
            new uint256[](0)
        );
    }

    function test_only_the_runner_makes_the_buy_at_first() public {
        uint256 id = _createWithRunner(relayer);
        assertEq(shoal.roundOf(id).runner, relayer);
        _buy(alice, id, 3);
        uint256 close = vm.getBlockTimestamp() + 1 hours;
        vm.warp(close);
        vm.expectRevert(abi.encodeWithSelector(Shoal.RunnerOnly.selector, close + 5 minutes));
        shoal.execute(id);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Shoal.RunnerOnly.selector, close + 5 minutes));
        shoal.execute(id);
        vm.warp(close + 5 minutes - 1);
        vm.expectRevert(abi.encodeWithSelector(Shoal.RunnerOnly.selector, close + 5 minutes));
        shoal.execute(id);
        vm.prank(relayer);
        shoal.execute(id);
        assertTrue(shoal.roundOf(id).bought);
    }

    function test_anyone_makes_the_buy_if_the_runner_does_not() public {
        uint256 id = _createWithRunner(relayer);
        _buy(alice, id, 3);
        vm.warp(block.timestamp + 1 hours + 5 minutes);
        vm.prank(bob);
        shoal.execute(id);
        assertTrue(shoal.roundOf(id).bought);
    }

    /// The opening this closes: a contract that buys, makes the round's buy and sells, all in one call.
    function test_a_stranger_cannot_wrap_the_buy_in_its_own_trade() public {
        uint256 id = _createWithRunner(relayer);
        _buy(alice, id, 3);
        vm.warp(block.timestamp + 1 hours);
        Wrapper w = new Wrapper();
        vm.expectRevert();
        w.wrap(shoal, id);
        // Without a runner the same call goes through, which is why a round can name one.
        uint256 start = vm.getBlockTimestamp();
        uint256 open = shoal.createRound(
            Shoal.Terms(
                address(token),
                SIZE,
                MIN_OUT,
                2,
                100,
                uint64(start + 1 hours),
                uint64(start + 2 hours),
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
        _buy(alice, open, 3);
        vm.warp(start + 1 hours);
        w.wrap(shoal, open);
        assertTrue(shoal.roundOf(open).bought);
    }

    function test_no_wallet_limit_when_it_is_zero() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 30);
        _buy(alice, id, 30);
        assertEq(shoal.roundOf(id).tickets, 60);
    }

    function test_create_refuses_a_paused_token() public {
        core.setPaused(true);
        vm.expectRevert(Shoal.TokenNotTradable.selector);
        _create(2, 100);
    }

    function test_create_refuses_a_token_past_trading() public {
        core.vault().setPhase(3);
        vm.expectRevert(Shoal.TokenNotTradable.selector);
        _create(2, 100);
    }

    function test_create_refuses_bad_sizes_counts_and_times() public {
        uint64 t = uint64(block.timestamp);
        vm.expectRevert(Shoal.BadTicketSize.selector);
        shoal.createRound(
            Shoal.Terms(address(token), 0, MIN_OUT, 2, 10, t + 1 hours, t + 2 hours, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        vm.expectRevert(Shoal.BadTicketSize.selector);
        shoal.createRound(
            Shoal.Terms(address(token), SIZE, 0, 2, 10, t + 1 hours, t + 2 hours, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        vm.expectRevert(Shoal.BadTicketCount.selector);
        shoal.createRound(
            Shoal.Terms(address(token), SIZE, MIN_OUT, 1, 10, t + 1 hours, t + 2 hours, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        vm.expectRevert(Shoal.BadTicketCount.selector);
        shoal.createRound(
            Shoal.Terms(address(token), SIZE, MIN_OUT, 5, 4, t + 1 hours, t + 2 hours, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        vm.expectRevert(Shoal.BadTicketCount.selector);
        shoal.createRound(
            Shoal.Terms(address(token), SIZE, MIN_OUT, 2, 4_096, t + 1 hours, t + 2 hours, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        vm.expectRevert(Shoal.BadTimes.selector);
        shoal.createRound(
            Shoal.Terms(address(token), SIZE, MIN_OUT, 2, 10, t, t + 2 hours, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        vm.expectRevert(Shoal.BadTimes.selector);
        shoal.createRound(
            Shoal.Terms(address(token), SIZE, MIN_OUT, 2, 10, t + 31 days, t + 32 days, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        vm.expectRevert(Shoal.BadTimes.selector);
        shoal.createRound(
            Shoal.Terms(
                address(token), SIZE, MIN_OUT, 2, 10, t + 1 hours, t + 1 hours + 9 minutes, 0, 0, address(0), 0, 1, 0
            ),
            new address[](0),
            new uint256[](0)
        );
        vm.expectRevert(Shoal.BadTimes.selector);
        shoal.createRound(
            Shoal.Terms(
                address(token), SIZE, MIN_OUT, 2, 10, t + 1 hours, t + 1 hours + 8 days, 0, 0, address(0), 0, 1, 0
            ),
            new address[](0),
            new uint256[](0)
        );
    }

    // -------------------------------------------------------------- buyTickets

    function test_tickets_take_exact_payment_and_grow_the_tree() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 3);
        assertEq(address(shoal).balance, 3 * SIZE);
        assertEq(shoal.roundOf(id).tickets, 3);
        (uint256 root, uint256 depth, uint256 size) = shoal.treeOf(id);
        assertEq(size, 4);
        assertEq(depth, 2);
        assertTrue(root != 0);
    }

    function test_tickets_can_be_read_back_in_pages() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 5);
        uint256[] memory all = shoal.ticketsOf(id, 0, 100);
        assertEq(all.length, 5);
        assertEq(all[0], 1000);
        assertEq(all[4], 1004);
        uint256[] memory page = shoal.ticketsOf(id, 3, 10);
        assertEq(page.length, 2);
        assertEq(page[0], 1003);
        assertEq(shoal.ticketsOf(id, 5, 10).length, 0);
        assertEq(shoal.ticketsOf(id, 9, 1).length, 0);
        assertEq(shoal.ticketsOf(99, 0, 10).length, 0);
        assertEq(shoal.ticketsOf(id, 2, 0).length, 0);
    }

    function test_tickets_refuse_wrong_payment() public {
        uint256 id = _create(2, 100);
        uint256[] memory c = new uint256[](2);
        c[0] = 11;
        c[1] = 12;
        vm.startPrank(alice);
        vm.expectRevert(Shoal.WrongValue.selector);
        shoal.buyTickets{value: 2 * SIZE - 1}(id, c);
        vm.expectRevert(Shoal.WrongValue.selector);
        shoal.buyTickets{value: 2 * SIZE + 1}(id, c);
        vm.stopPrank();
    }

    function test_tickets_refuse_none_and_too_many_at_once() public {
        uint256 id = _create(2, 100);
        vm.startPrank(alice);
        vm.expectRevert(Shoal.TooManyTickets.selector);
        shoal.buyTickets(id, new uint256[](0));
        uint256[] memory c = new uint256[](33);
        for (uint256 i; i < 33; ++i) {
            c[i] = 500 + i;
        }
        vm.expectRevert(Shoal.TooManyTickets.selector);
        shoal.buyTickets{value: 33 * SIZE}(id, c);
        vm.stopPrank();
    }

    function test_tickets_refuse_a_full_round() public {
        uint256 id = _create(2, 3);
        _buy(alice, id, 3);
        uint256[] memory c = new uint256[](1);
        c[0] = 77;
        vm.prank(bob);
        vm.expectRevert(Shoal.RoundFull.selector);
        shoal.buyTickets{value: SIZE}(id, c);
    }

    function test_tickets_refuse_a_repeated_zero_or_oversized_commitment() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 1);
        uint256[] memory c = new uint256[](1);
        vm.startPrank(bob);
        c[0] = 1000; // alice's
        vm.expectRevert();
        shoal.buyTickets{value: SIZE}(id, c);
        c[0] = 0;
        vm.expectRevert();
        shoal.buyTickets{value: SIZE}(id, c);
        c[0] = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
        vm.expectRevert();
        shoal.buyTickets{value: SIZE}(id, c);
        c[0] = shoal.EMPTY_LEAF();
        vm.expectRevert();
        shoal.buyTickets{value: SIZE}(id, c);
        vm.stopPrank();
    }

    function test_tickets_refuse_after_the_sale_and_for_no_round() public {
        uint256 id = _create(2, 100);
        uint256[] memory c = new uint256[](1);
        c[0] = 5;
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.None));
        shoal.buyTickets{value: SIZE}(99, c);
        _buy(alice, id, 2);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Ready));
        shoal.buyTickets{value: SIZE}(id, c);
    }

    function test_the_same_commitment_may_join_two_rounds() public {
        uint256 a = _create(2, 100);
        uint256 b = _create(2, 100);
        uint256[] memory c = new uint256[](1);
        c[0] = 4242;
        vm.startPrank(alice);
        shoal.buyTickets{value: SIZE}(a, c);
        shoal.buyTickets{value: SIZE}(b, c);
        vm.stopPrank();
    }

    // ----------------------------------------------------------------- execute

    function test_execute_buys_once_at_one_price() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 3);
        _buy(bob, id, 2);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Open));
        shoal.execute(id);
        vm.warp(block.timestamp + 1 hours);
        vm.prank(bob);
        shoal.execute(id);
        Shoal.Round memory r = shoal.roundOf(id);
        assertTrue(r.bought);
        assertEq(r.tokensPerTicket, 10_000e18);
        assertEq(r.backPerTicket, 0);
        assertEq(token.balanceOf(address(shoal)), 50_000e18);
        assertEq(address(shoal).balance, 0);
        assertEq(uint8(shoal.stateOf(id)), uint8(Shoal.State.Bought));
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Bought));
        shoal.execute(id);
    }

    function test_execute_shares_out_what_openfour_sends_back() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 4);
        core.setStock(30_000e18); // only 3 tickets' worth can be bought
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        Shoal.Round memory r = shoal.roundOf(id);
        assertEq(r.tokensPerTicket, 7_500e18);
        assertEq(r.backPerTicket, SIZE / 4);
        assertEq(address(shoal).balance, SIZE);
    }

    function test_execute_fails_below_the_price_limit_and_the_round_can_be_refunded() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 2);
        core.setPrice(3e12); // 3,333 per ticket, under the limit of 5,000
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert();
        shoal.execute(id);
        assertEq(uint8(shoal.stateOf(id)), uint8(Shoal.State.Ready));
        vm.warp(shoal.roundOf(id).executeEnd);
        assertEq(uint8(shoal.stateOf(id)), uint8(Shoal.State.Failed));
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.execute(id);
    }

    function test_execute_counts_what_arrived_for_a_token_that_takes_a_cut() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        // The mock mints, so nothing is cut on the way in; the cut shows on the way out.
        token.setTax(1_000);
        Shoal.Proof memory p = _proof(id, 1, _claimMsg(fresh, address(0), 0));
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        assertEq(token.balanceOf(fresh), 9_000e18);
    }

    function test_execute_with_too_few_tickets_is_a_failed_round() public {
        uint256 id = _create(3, 100);
        _buy(alice, id, 2);
        vm.warp(block.timestamp + 1 hours);
        assertEq(uint8(shoal.stateOf(id)), uint8(Shoal.State.Failed));
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.execute(id);
    }

    function test_execute_cannot_be_reentered_through_openfour() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 2);
        vm.warp(block.timestamp + 1 hours);
        core.setReenter(address(shoal), abi.encodeCall(Shoal.execute, (id)));
        shoal.execute(id); // the mock requires that its inner call failed
        assertEq(token.balanceOf(address(shoal)), 20_000e18);
    }

    function test_a_round_keeps_the_core_it_was_opened_with() public {
        uint256 id = _create(2, 100);
        assertEq(shoal.roundOf(id).core, address(core));
    }

    // ------------------------------------------------------------------- claim

    function test_claim_pays_the_share_to_the_named_address() public {
        uint256 id = _bought(3);
        Shoal.Proof memory p = _proof(id, 111, _claimMsg(fresh, address(0), 0));
        vm.prank(relayer);
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        assertEq(token.balanceOf(fresh), 10_000e18);
        assertTrue(shoal.nullifierUsed(id, 111));
        assertEq(shoal.roundOf(id).spent, 1);
    }

    function test_claim_pays_the_relayer_its_fee_in_tokens() public {
        uint256 id = _bought(3);
        Shoal.Proof memory p = _proof(id, 111, _claimMsg(fresh, relayer, 100e18));
        vm.prank(relayer);
        shoal.claim(id, 0, p, fresh, relayer, 100e18, 0);
        assertEq(token.balanceOf(fresh), 9_900e18);
        assertEq(token.balanceOf(relayer), 100e18);
    }

    function test_claim_also_pays_the_unspent_native() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 4);
        core.setStock(30_000e18);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        Shoal.Proof memory p = _proof(id, 5, _claimMsg(fresh, address(0), 0));
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        assertEq(fresh.balance, SIZE / 4);
        assertEq(token.balanceOf(fresh), 7_500e18);
    }

    function test_claim_carries_a_gift_of_coin_to_the_new_address() public {
        uint256 id = _bought(3);
        uint256 gift = 0.0003 ether;
        vm.deal(relayer, 1 ether);
        Shoal.Proof memory p = _proof(id, 111, shoal.messageFor(1, fresh, relayer, 500e18, gift));
        // the sender must add exactly the gift the proof names
        vm.startPrank(relayer);
        vm.expectRevert(Shoal.WrongValue.selector);
        shoal.claim(id, 0, p, fresh, relayer, 500e18, gift);
        vm.expectRevert(Shoal.WrongValue.selector);
        shoal.claim{value: gift - 1}(id, 0, p, fresh, relayer, 500e18, gift);
        vm.expectRevert(Shoal.WrongValue.selector);
        shoal.claim{value: gift + 1}(id, 0, p, fresh, relayer, 500e18, gift);
        shoal.claim{value: gift}(id, 0, p, fresh, relayer, 500e18, gift);
        vm.stopPrank();
        assertEq(fresh.balance, gift);
        assertEq(token.balanceOf(fresh), 9_500e18);
        assertEq(token.balanceOf(relayer), 500e18);
        assertEq(address(shoal).balance, 0);
    }

    function test_a_gift_cannot_be_dropped_or_changed_by_the_sender() public {
        uint256 id = _bought(3);
        vm.deal(relayer, 1 ether);
        Shoal.Proof memory p = _proof(id, 111, shoal.messageFor(1, fresh, relayer, 500e18, 0.0003 ether));
        vm.startPrank(relayer);
        // keeps the fee but sends no gift
        vm.expectRevert(Shoal.WrongMessage.selector);
        shoal.claim(id, 0, p, fresh, relayer, 500e18, 0);
        // sends a smaller gift
        vm.expectRevert(Shoal.WrongMessage.selector);
        shoal.claim{value: 1}(id, 0, p, fresh, relayer, 500e18, 1);
        vm.stopPrank();
    }

    function test_money_sent_with_a_claim_that_names_no_gift_is_refused() public {
        uint256 id = _bought(3);
        Shoal.Proof memory p = _proof(id, 111, _claimMsg(fresh, address(0), 0));
        vm.deal(address(this), 1 ether);
        vm.expectRevert(Shoal.WrongValue.selector);
        shoal.claim{value: 1}(id, 0, p, fresh, address(0), 0, 0);
    }

    function test_payers_and_payouts_are_readable() public {
        uint256 id = _bought(3);
        // _bought sells its tickets from this test contract's buyers; whoever paid is recorded per ticket
        address payer0 = shoal.payerOf(id, 0);
        assertTrue(payer0 != address(0));
        vm.expectRevert();
        shoal.payerOf(id, 3);
        assertEq(shoal.paidTo(id, 111), address(0));
        assertFalse(shoal.nullifierUsed(id, 111));
        Shoal.Proof memory p = _proof(id, 111, _claimMsg(fresh, address(0), 0));
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        assertEq(shoal.paidTo(id, 111), fresh);
        assertTrue(shoal.nullifierUsed(id, 111));
        // another round knows nothing of it
        assertEq(shoal.paidTo(id + 1, 111), address(0));
    }

    function test_claim_refuses_a_spent_ticket() public {
        uint256 id = _bought(3);
        Shoal.Proof memory p = _proof(id, 111, _claimMsg(fresh, address(0), 0));
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        vm.expectRevert(Shoal.TicketAlreadySpent.selector);
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
    }

    function test_claim_refuses_a_changed_recipient_relayer_or_fee() public {
        uint256 id = _bought(3);
        Shoal.Proof memory p = _proof(id, 111, _claimMsg(fresh, relayer, 100e18));
        vm.expectRevert(Shoal.WrongMessage.selector);
        shoal.claim(id, 0, p, bob, relayer, 100e18, 0);
        vm.expectRevert(Shoal.WrongMessage.selector);
        shoal.claim(id, 0, p, fresh, bob, 100e18, 0);
        vm.expectRevert(Shoal.WrongMessage.selector);
        shoal.claim(id, 0, p, fresh, relayer, 101e18, 0);
        // and a message made for any other action is not a claim message
        p.message = shoal.messageFor(2, fresh, relayer, 100e18, 0);
        vm.expectRevert(Shoal.WrongMessage.selector);
        shoal.claim(id, 0, p, fresh, relayer, 100e18, 0);
    }

    function test_claim_refuses_a_wrong_scope_root_or_depth() public {
        uint256 id = _bought(3);
        uint256 other = _create(2, 100);
        Shoal.Proof memory p = _proof(id, 111, _claimMsg(fresh, address(0), 0));
        p.scope = shoal.spendScope(other, 0);
        vm.expectRevert(Shoal.WrongScope.selector);
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        p = _proof(id, 111, _claimMsg(fresh, address(0), 0));
        p.merkleTreeRoot += 1;
        vm.expectRevert(Shoal.WrongRoot.selector);
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        p = _proof(id, 111, _claimMsg(fresh, address(0), 0));
        p.merkleTreeDepth += 1;
        vm.expectRevert(Shoal.WrongDepth.selector);
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
    }

    function test_claim_refuses_a_proof_the_verifier_rejects() public {
        uint256 id = _bought(3);
        verifier.setAnswer(false);
        Shoal.Proof memory p = _proof(id, 111, _claimMsg(fresh, address(0), 0));
        vm.expectRevert(Shoal.InvalidProof.selector);
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
    }

    function test_claim_refuses_a_fee_over_the_cap_or_with_no_relayer() public {
        uint256 id = _bought(3);
        Shoal.Proof memory p = _proof(id, 111, _claimMsg(fresh, relayer, 1_000e18 + 1));
        vm.expectRevert(Shoal.FeeTooHigh.selector);
        shoal.claim(id, 0, p, fresh, relayer, 1_000e18 + 1, 0);
        p = _proof(id, 111, _claimMsg(fresh, address(0), 1));
        vm.expectRevert(Shoal.FeeTooHigh.selector);
        shoal.claim(id, 0, p, fresh, address(0), 1, 0);
        p = _proof(id, 111, _claimMsg(fresh, relayer, 1_000e18));
        shoal.claim(id, 0, p, fresh, relayer, 1_000e18, 0); // exactly the cap passes
    }

    function test_claim_refuses_the_zero_address_and_the_wrong_state() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 2);
        Shoal.Proof memory p = _proof(id, 111, _claimMsg(fresh, address(0), 0));
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Open));
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        p = _proof(id, 111, _claimMsg(address(0), address(0), 0));
        vm.expectRevert(Shoal.NoRecipient.selector);
        shoal.claim(id, 0, p, address(0), address(0), 0, 0);
    }

    function test_a_recipient_that_refuses_native_only_blocks_itself() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 4);
        core.setStock(30_000e18);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        address refuser = address(new Refuser());
        Shoal.Proof memory p = _proof(id, 5, _claimMsg(refuser, address(0), 0));
        vm.expectRevert(Shoal.TransferFailed.selector);
        shoal.claim(id, 0, p, refuser, address(0), 0, 0);
        // the ticket is not spent, and can be claimed to an address that accepts
        assertFalse(shoal.nullifierUsed(id, 5));
        p = _proof(id, 5, _claimMsg(fresh, address(0), 0));
        shoal.claim(id, 0, p, fresh, address(0), 0, 0);
    }

    // ------------------------------------------------------------------ refund

    event Refunded(uint256 indexed id, address indexed payer, uint256 tickets, uint256 amount);

    function test_refund_pays_a_wallet_its_tickets_back_from_a_failed_round() public {
        uint256 id = _create(5, 100);
        _buy(alice, id, 2);
        _buy(bob, id, 1);
        _buy(alice, id, 1);
        vm.warp(block.timestamp + 1 hours);
        uint256 aliceBefore = alice.balance;
        uint256 bobBefore = bob.balance;

        vm.expectEmit(true, true, false, true, address(shoal));
        emit Refunded(id, alice, 3, 3 * SIZE);
        shoal.refund(id, alice);
        assertEq(alice.balance, aliceBefore + 3 * SIZE);
        assertEq(bob.balance, bobBefore);
        assertEq(shoal.boughtBy(id, alice), 0);
        assertEq(shoal.roundOf(id).spent, 3);
        assertEq(address(shoal).balance, SIZE);

        shoal.refund(id, bob);
        assertEq(bob.balance, bobBefore + SIZE);
        assertEq(shoal.roundOf(id).spent, 4);
        assertEq(address(shoal).balance, 0);
    }

    function test_refund_cannot_be_taken_twice() public {
        uint256 id = _create(5, 100);
        _buy(alice, id, 2);
        _buy(bob, id, 2);
        vm.warp(block.timestamp + 1 hours);
        shoal.refund(id, alice);
        uint256 after_ = alice.balance;
        vm.expectRevert(Shoal.NothingToRefund.selector);
        shoal.refund(id, alice);
        vm.prank(alice);
        vm.expectRevert(Shoal.NothingToRefund.selector);
        shoal.refund(id, alice);
        assertEq(alice.balance, after_);
        assertEq(address(shoal).balance, 2 * SIZE); // bob's money is still there
    }

    function test_refund_is_refused_for_a_wallet_that_bought_nothing() public {
        uint256 id = _create(3, 100);
        _buy(alice, id, 2);
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(Shoal.NothingToRefund.selector);
        shoal.refund(id, bob);
        vm.expectRevert(Shoal.NothingToRefund.selector);
        shoal.refund(id, address(0));
        vm.prank(bob);
        vm.expectRevert(Shoal.NothingToRefund.selector);
        shoal.refund(id, fresh);
        assertEq(address(shoal).balance, 2 * SIZE);
    }

    /// Whoever sends the call, the money goes to the wallet that paid.
    function test_anyone_may_send_a_refund_and_it_goes_to_the_payer() public {
        uint256 id = _create(3, 100);
        _buy(alice, id, 2);
        vm.warp(block.timestamp + 1 hours);
        uint256 before = alice.balance;
        vm.prank(fresh);
        shoal.refund(id, alice);
        assertEq(alice.balance, before + 2 * SIZE);
        assertEq(fresh.balance, 0);
        assertEq(address(shoal).balance, 0);
    }

    function test_refund_works_for_a_round_with_a_single_ticket() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 1);
        vm.warp(block.timestamp + 1 hours);
        uint256 before = alice.balance;
        shoal.refund(id, alice);
        assertEq(alice.balance, before + SIZE);
        assertEq(address(shoal).balance, 0);
    }

    function test_refund_is_refused_in_every_state_but_failed() public {
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.None));
        shoal.refund(99, alice);
        uint256 id = _create(2, 100);
        _buy(alice, id, 2);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Open));
        shoal.refund(id, alice);
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Ready));
        shoal.refund(id, alice);
        shoal.execute(id);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Bought));
        shoal.refund(id, alice);
        vm.warp(block.timestamp + 30 days);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Bought));
        shoal.refund(id, alice);
    }

    /// A round whose buy was never made in time pays back like one that sold too few tickets.
    function test_refund_pays_back_a_round_whose_buy_was_not_made_in_time() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 2);
        _buy(bob, id, 3);
        vm.warp(shoal.roundOf(id).executeEnd);
        uint256 aliceBefore = alice.balance;
        uint256 bobBefore = bob.balance;
        shoal.refund(id, bob);
        shoal.refund(id, alice);
        assertEq(alice.balance, aliceBefore + 2 * SIZE);
        assertEq(bob.balance, bobBefore + 3 * SIZE);
        assertEq(address(shoal).balance, 0);
    }

    /// A payer that cannot take the coin is not paid, keeps its tickets, and
    /// holds up nobody else.
    function test_refund_to_a_payer_that_refuses_coin_reverts_and_can_be_sent_again() public {
        Refuser refuser = new Refuser();
        vm.deal(address(refuser), 1 ether);
        uint256 id = _create(5, 100);
        _buy(address(refuser), id, 2);
        _buy(alice, id, 1);
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(Shoal.TransferFailed.selector);
        shoal.refund(id, address(refuser));
        assertEq(shoal.boughtBy(id, address(refuser)), 2);
        assertEq(shoal.roundOf(id).spent, 0);
        shoal.refund(id, alice);
        assertEq(address(shoal).balance, 2 * SIZE);
    }

    // ---------------------------------------------------------------- isBacker

    function test_backer_proofs_are_refused_under_the_spend_scope_and_while_open() public {
        uint256 id = _create(2, 100);
        _buy(alice, id, 2);
        Shoal.Proof memory p = _proof(id, 9, 1);
        p.scope = 12345;
        assertFalse(shoal.isBacker(id, p)); // still open
        vm.warp(block.timestamp + 1 hours);
        p = _proof(id, 9, 1);
        assertFalse(shoal.isBacker(id, p)); // the spend scope
        p.scope = 12345;
        assertTrue(shoal.isBacker(id, p));
        p.merkleTreeRoot += 1;
        assertFalse(shoal.isBacker(id, p));
        assertFalse(shoal.isBacker(99, p));
    }

    // ---------------------------------------------------------------- scopes

    function test_spend_scopes_differ_by_round_contract_and_chain() public {
        uint256 a = shoal.spendScope(1, 0);
        assertTrue(a != shoal.spendScope(2, 0));
        Shoal other = new Shoal(shoal.registry(), shoal.verifier());
        assertTrue(a != other.spendScope(1, 0));
        vm.chainId(56);
        assertTrue(a != shoal.spendScope(1, 0));
    }

    // ------------------------------------------------------------------- fuzz

    /// Whatever the tickets, the price and the stock, a round that buys never
    /// promises more than it holds, and every ticket can be claimed.
    function testFuzz_a_bought_round_is_always_solvent(uint8 nA, uint8 nB, uint64 price, uint96 stock) public {
        uint256 a = bound(nA, 1, 32);
        uint256 b = bound(nB, 1, 32);
        core.setPrice(bound(price, 1e9, 2e12));
        core.setStock(bound(stock, (a + b) * MIN_OUT, type(uint96).max));
        uint256 id = _create(2, 100);
        _buy(alice, id, a);
        _buy(bob, id, b);
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        Shoal.Round memory r = shoal.roundOf(id);
        uint256 n = a + b;
        assertGe(token.balanceOf(address(shoal)), r.tokensPerTicket * n);
        assertGe(address(shoal).balance, r.backPerTicket * n);
        assertGe(r.tokensPerTicket, MIN_OUT);
        for (uint256 i; i < n; ++i) {
            address to = address(uint160(0x10000 + i));
            Shoal.Proof memory p = _proof(id, 7000 + i, _claimMsg(to, address(0), 0));
            shoal.claim(id, 0, p, to, address(0), 0, 0);
            assertEq(token.balanceOf(to), r.tokensPerTicket);
            assertEq(to.balance, r.backPerTicket);
        }
        // what is left is only rounding dust, under one unit per ticket
        assertLt(token.balanceOf(address(shoal)), n);
        assertLt(address(shoal).balance, n);
    }

    /// A failed round pays every wallet back in full, in either order, and ends empty.
    function testFuzz_a_failed_round_pays_everything_back(uint8 nA, uint8 nB, bool bobFirst, address sender) public {
        uint256 a = bound(nA, 1, 32);
        uint256 b = bound(nB, 1, 32);
        uint256 id = _create(2, 100);
        _buy(alice, id, a);
        _buy(bob, id, b);
        vm.warp(block.timestamp + 2 hours);
        uint256 aliceBefore = alice.balance;
        uint256 bobBefore = bob.balance;
        vm.startPrank(sender);
        shoal.refund(id, bobFirst ? bob : alice);
        shoal.refund(id, bobFirst ? alice : bob);
        vm.stopPrank();
        assertEq(alice.balance, aliceBefore + a * SIZE);
        assertEq(bob.balance, bobBefore + b * SIZE);
        assertEq(shoal.roundOf(id).spent, a + b);
        assertEq(address(shoal).balance, 0);
    }

    /// The same for a round paid in a quote asset.
    function testFuzz_a_failed_quoted_round_pays_everything_back(uint8 nA, uint8 nB) public {
        MockToken usd = _quoted();
        uint256 a = bound(nA, 1, 32);
        uint256 b = bound(nB, 1, 32);
        uint256 id = _create(2, 100);
        _buyQuoted(alice, id, a);
        _buyQuoted(bob, id, b);
        vm.warp(block.timestamp + 2 hours);
        uint256 aliceBefore = usd.balanceOf(alice);
        uint256 bobBefore = usd.balanceOf(bob);
        shoal.refund(id, alice);
        assertEq(usd.balanceOf(alice), aliceBefore + a * SIZE);
        assertEq(usd.balanceOf(address(shoal)), b * SIZE);
        shoal.refund(id, bob);
        assertEq(usd.balanceOf(bob), bobBefore + b * SIZE);
        assertEq(usd.balanceOf(address(shoal)), 0);
        vm.expectRevert(Shoal.NothingToRefund.selector);
        shoal.refund(id, alice);
    }

    /// Two rounds on one contract never touch each other's money.
    function test_rounds_are_kept_apart() public {
        uint256 a = _create(2, 100);
        uint256 b = _create(3, 100);
        _buy(alice, a, 2);
        _buy(bob, b, 2); // b will fail: too few tickets
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(a);
        assertEq(address(shoal).balance, 2 * SIZE); // b's money is untouched
        uint256 before = bob.balance;
        shoal.refund(b, bob);
        assertEq(bob.balance, before + 2 * SIZE);
        assertEq(address(shoal).balance, 0);
        // a's buyer has nothing to take back from b, and a pays nothing back
        vm.expectRevert(Shoal.NothingToRefund.selector);
        shoal.refund(b, alice);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Bought));
        shoal.refund(a, alice);
        assertEq(token.balanceOf(address(shoal)), 20_000e18);
    }
}

/// Stands in for a contract that trades around a round's buy.
contract Wrapper {
    function wrap(Shoal shoal, uint256 id) external {
        // (its own buy would go here)
        shoal.execute(id);
        // (and its own sell here)
    }
}
