// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Shoal} from "../src/Shoal.sol";
import {IOpenFourRegistry} from "../src/interfaces/IOpenFour.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {MockCore, MockRegistry, MockToken, MockVault, MockVerifier} from "./mocks/Mocks.sol";

/// The edges of Shoal's rules: the exact second a window opens and closes, the
/// largest round the contract allows, a gift in a round paid in another asset,
/// the wallet floor, and every way back into the contract while it is paying.

// ------------------------------------------------------------------ stand-ins

/// Makes one call of its owner's choosing the moment it is paid or poked, and
/// keeps what came back. It never reverts, so the payment that woke it goes
/// through and the test can read why the inner call was refused.
contract Reenterer {
    address public target;
    bytes public data;
    uint256 public value;
    bool public armed;
    bool public fired;
    bool public ok;
    bytes public ret;

    function arm(address target_, bytes calldata data_, uint256 value_) external {
        target = target_;
        data = data_;
        value = value_;
        armed = true;
        fired = false;
        ok = false;
        ret = "";
    }

    /// Called by a token or a Core that hands control to it.
    function poke() public {
        if (!armed) return;
        armed = false;
        fired = true;
        (ok, ret) = target.call{value: value}(data);
    }

    /// The same call, made while nothing is being paid.
    function fireNow() external {
        armed = true;
        poke();
    }

    receive() external payable {
        poke();
    }
}

/// A token that hands control to a hook after every transfer, as a token with
/// a transfer hook does. With no hook set it is a plain token.
contract HookToken {
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    Reenterer public hook;

    function setHook(Reenterer h) external {
        hook = h;
    }

    function mint(address to, uint256 amount) external {
        totalSupply += amount;
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) private {
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        if (address(hook) != address(0)) hook.poke();
    }
}

/// The mock OpenFour, selling whichever token it is asked for, and able to
/// hand control to a hook in the middle of the buy.
contract HookCore {
    address public immutable wrappedNative = address(0xBEEF);
    MockVault public immutable vault;
    uint256 public price = 1e12;
    uint256 public stock = type(uint256).max;
    address public quote = address(0xBEEF);
    Reenterer public hook;

    constructor() {
        vault = new MockVault();
    }

    function setHook(Reenterer h) external {
        hook = h;
    }

    function setStock(uint256 s) external {
        stock = s;
    }

    function setQuote(address q) external {
        quote = q;
    }

    function tokens(address token)
        external
        view
        returns (
            uint32,
            address,
            uint256,
            address,
            string memory,
            string memory,
            uint256,
            uint256,
            uint256,
            address quoteAsset,
            address vault_,
            address,
            address,
            address,
            address,
            address,
            uint256,
            bool exists_,
            bool paused_,
            bool
        )
    {
        return (
            1,
            address(0),
            0,
            token,
            "",
            "",
            0,
            0,
            0,
            quote,
            address(vault),
            address(0),
            address(0),
            address(0),
            address(0),
            address(0),
            0,
            true,
            false,
            false
        );
    }

    function buyByBudget(address token, uint256 maxPayAmount, uint256 minAmountOut, uint256, bytes calldata)
        external
        payable
    {
        bool native = quote == wrappedNative;
        require(msg.value == (native ? maxPayAmount : 0), "value");
        uint256 out = (maxPayAmount * 1e18) / price;
        if (out > stock) out = stock;
        require(out >= minAmountOut, "slippage");
        uint256 cost = (out * price) / 1e18;
        HookToken(token).mint(msg.sender, out);
        if (address(hook) != address(0)) hook.poke();
        if (!native) {
            require(HookToken(quote).transferFrom(msg.sender, address(this), cost), "pull");
        } else if (maxPayAmount > cost) {
            (bool sent,) = msg.sender.call{value: maxPayAmount - cost}("");
            require(sent, "refund");
        }
    }
}

// ------------------------------------------------------------------- re-entry

/// Every way back into Shoal while it is paying: a recipient or a payer that
/// runs code when paid coin, a token or a quote asset with a transfer hook, a
/// quote asset that calls back while tickets are paid for, and a Core that
/// calls back in the middle of the buy. Each tries the four calls that move
/// money, each of them a call that goes through when made at any other time
/// (shown at the end of every test), and each must be refused as `Reentered`.
contract ReentryTest is Test {
    Shoal shoal;
    HookCore core;
    MockVerifier verifier;
    HookToken plain;
    HookToken hooked;
    Reenterer attacker;

    address alice = makeAddr("alice");
    address fresh = makeAddr("fresh");
    address sink = makeAddr("sink");

    uint256 constant SIZE = 0.01 ether;
    uint256 constant MIN_OUT = 5_000e18;
    uint256 constant KINDS = 4; // claim, refund, buyTickets, execute
    uint256 t0;
    uint256 nextCommitment = 1000;

    // What the attacker aims at: a round in each state, all in plain coin and a plain token.
    uint256 rBought;
    uint256 rFailed;
    uint256 rOpen;
    uint256[KINDS] rReady; // one for each test loop, plus none to spare: the control uses the last

    function setUp() public {
        t0 = vm.getBlockTimestamp();
        core = new HookCore();
        verifier = new MockVerifier();
        shoal = new Shoal(
            IOpenFourRegistry(address(new MockRegistry(address(core)))), ISemaphoreVerifier(address(verifier))
        );
        plain = new HookToken();
        hooked = new HookToken();
        attacker = new Reenterer();
        hooked.setHook(attacker);
        vm.deal(alice, 100 ether);
        vm.deal(address(attacker), 1 ether);

        rBought = _round(address(plain), 2, 1 hours);
        _buy(rBought, 3);
        rFailed = _round(address(plain), 5, 1 hours);
        _buy(rFailed, 2);
        rOpen = _round(address(plain), 2, 3 hours);
        rReady[0] = _round(address(plain), 2, 1 hours);
        _buy(rReady[0], 2);
    }

    // ---------------------------------------------------------------- helpers

    function _round(address token, uint32 minT, uint256 commitIn) internal returns (uint256) {
        return shoal.createRound(
            Shoal.Terms(
                token,
                SIZE,
                MIN_OUT,
                minT,
                100,
                uint64(t0 + commitIn),
                uint64(t0 + commitIn + 1 hours),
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

    function _commitments(uint256 n) internal returns (uint256[] memory c) {
        c = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            c[i] = nextCommitment++;
        }
    }

    function _buy(uint256 id, uint256 n) internal {
        uint256[] memory c = _commitments(n);
        vm.prank(alice);
        shoal.buyTickets{value: n * SIZE}(id, c);
    }

    function _buyQuoted(uint256 id, uint256 n) internal {
        uint256[] memory c = _commitments(n);
        vm.prank(alice);
        shoal.buyTickets(id, c);
    }

    /// The attacker itself buys tickets, so that a failed round pays it back.
    function _buyAsAttacker(uint256 id, uint256 n) internal {
        attacker.arm(address(shoal), abi.encodeCall(Shoal.buyTickets, (id, _commitments(n))), n * SIZE);
        attacker.fireNow();
        assertTrue(attacker.ok(), "the attacker could not buy tickets");
    }

    /// A round whose tickets are paid in the token with the hook.
    function _quotedRound(uint32 minT, uint256 commitIn) internal returns (uint256 id) {
        core.setQuote(address(hooked));
        id = _round(address(plain), minT, commitIn);
        core.setQuote(address(0xBEEF));
        hooked.mint(alice, 100 ether);
        vm.prank(alice);
        hooked.approve(address(shoal), type(uint256).max);
    }

    /// The sale of the hour-long rounds closes, and the one that is to be bought is bought.
    function _close() internal {
        vm.warp(t0 + 1 hours);
        shoal.execute(rBought);
    }

    function _proof(uint256 id, uint256 nullifier, uint256 message) internal view returns (Shoal.Proof memory p) {
        (uint256 root, uint256 depth,) = shoal.treeOf(id);
        p.merkleTreeDepth = depth;
        p.merkleTreeRoot = root;
        p.nullifier = nullifier;
        p.message = message;
        p.scope = shoal.spendScope(id, 0);
    }

    /// The call the attacker makes from inside: one that is in order in every
    /// respect, so that the only thing that can refuse it is the guard.
    function _payload(uint256 kind) internal view returns (bytes memory data, uint256 value) {
        if (kind == 0) {
            Shoal.Proof memory p = _proof(rBought, 9001, shoal.messageFor(1, sink, address(0), 0, 0));
            return (abi.encodeCall(Shoal.claim, (rBought, 0, p, sink, address(0), 0, 0)), 0);
        }
        if (kind == 1) {
            return (abi.encodeCall(Shoal.refund, (rFailed, alice)), 0);
        }
        if (kind == 2) {
            uint256[] memory c = new uint256[](1);
            c[0] = 424242;
            return (abi.encodeCall(Shoal.buyTickets, (rOpen, c)), SIZE);
        }
        return (abi.encodeCall(Shoal.execute, (rReady[0])), 0);
    }

    function _arm(uint256 kind) internal {
        (bytes memory data, uint256 value) = _payload(kind);
        attacker.arm(address(shoal), data, value);
    }

    /// The attacker was given control, made its call, and was refused by the guard and nothing else.
    function _assertRefused(uint256 kind) internal view {
        assertTrue(attacker.fired(), "the attacker was never given control");
        assertFalse(attacker.ok(), "the call from inside went through");
        assertEq(attacker.ret(), abi.encodeWithSelector(Shoal.Reentered.selector), "refused, but not by the guard");
        // Nothing the inner call would have done has happened.
        if (kind == 0) assertFalse(shoal.nullifierUsed(rBought, 9001));
        if (kind == 1) assertEq(shoal.boughtBy(rFailed, alice), 2);
        if (kind == 2) assertEq(shoal.roundOf(rOpen).tickets, 0);
        if (kind == 3) assertFalse(shoal.roundOf(rReady[0]).bought);
    }

    /// The same four calls from the same contract, made while nothing is being
    /// paid, all go through. So inside a payment it was the guard that stopped them.
    function _assertTheSameCallsGoThroughOutside() internal {
        for (uint256 kind; kind < KINDS; ++kind) {
            (bytes memory data, uint256 value) = _payload(kind);
            attacker.arm(address(shoal), data, value);
            attacker.fireNow();
            assertTrue(attacker.ok(), "a call that should be in order was refused");
        }
        assertEq(shoal.paidTo(rBought, 9001), sink);
        assertEq(shoal.boughtBy(rFailed, alice), 0);
        assertEq(shoal.roundOf(rOpen).tickets, 1);
        assertTrue(shoal.roundOf(rReady[0]).bought);
    }

    // ------------------------------------------------------------ during claim

    /// The recipient of a claim runs code when the coin of the gift arrives.
    function test_a_recipient_paid_coin_by_a_claim_cannot_reenter() public {
        uint256 id = _round(address(plain), 2, 1 hours);
        _buy(id, KINDS);
        _close();
        shoal.execute(id);
        address to = address(attacker);
        for (uint256 kind; kind < KINDS; ++kind) {
            _arm(kind);
            shoal.claim{value: 1}(
                id, 0, _proof(id, kind + 1, shoal.messageFor(1, to, address(0), 0, 1)), to, address(0), 0, 1
            );
            _assertRefused(kind);
            // The claim itself was paid in full.
            assertEq(plain.balanceOf(to), (kind + 1) * 10_000e18);
        }
        _assertTheSameCallsGoThroughOutside();
    }

    /// The round's token has a transfer hook, which runs when a claim pays the share.
    function test_a_token_with_a_hook_cannot_reenter_during_a_claim() public {
        uint256 id = _round(address(hooked), 2, 1 hours);
        _buy(id, KINDS);
        _close();
        shoal.execute(id);
        for (uint256 kind; kind < KINDS; ++kind) {
            _arm(kind);
            shoal.claim(
                id, 0, _proof(id, kind + 1, shoal.messageFor(1, fresh, address(0), 0, 0)), fresh, address(0), 0, 0
            );
            _assertRefused(kind);
            assertEq(hooked.balanceOf(fresh), (kind + 1) * 10_000e18);
        }
        _assertTheSameCallsGoThroughOutside();
    }

    /// The asset the tickets were paid in has a hook, which runs when a claim
    /// pays out what the buy left unspent.
    function test_a_quote_asset_with_a_hook_cannot_reenter_during_a_claim() public {
        uint256 id = _quotedRound(2, 1 hours);
        _buyQuoted(id, KINDS);
        _close();
        // Half of what the pot could buy is on sale, so half of every ticket is left over.
        core.setQuote(address(hooked));
        core.setStock(KINDS * 5_000e18);
        shoal.execute(id);
        core.setStock(type(uint256).max);
        core.setQuote(address(0xBEEF));
        assertEq(shoal.roundOf(id).backPerTicket, SIZE / 2);
        for (uint256 kind; kind < KINDS; ++kind) {
            _arm(kind);
            shoal.claim(
                id, 0, _proof(id, kind + 1, shoal.messageFor(1, fresh, address(0), 0, 0)), fresh, address(0), 0, 0
            );
            _assertRefused(kind);
            assertEq(hooked.balanceOf(fresh), (kind + 1) * (SIZE / 2));
        }
        _assertTheSameCallsGoThroughOutside();
    }

    // ----------------------------------------------------------- during refund

    /// The wallet a refund pays is a contract, which runs code when the coin arrives.
    function test_a_payer_paid_coin_by_a_refund_cannot_reenter() public {
        uint256[KINDS] memory ids;
        for (uint256 kind; kind < KINDS; ++kind) {
            ids[kind] = _round(address(plain), 5, 1 hours);
            _buyAsAttacker(ids[kind], 2);
        }
        _close();
        address payer = address(attacker);
        uint256 before = payer.balance;
        for (uint256 kind; kind < KINDS; ++kind) {
            _arm(kind);
            shoal.refund(ids[kind], payer);
            _assertRefused(kind);
            // The refund itself was paid in full, once.
            assertEq(payer.balance, before + (kind + 1) * 2 * SIZE);
            assertEq(shoal.boughtBy(ids[kind], payer), 0);
        }
        _assertTheSameCallsGoThroughOutside();
    }

    /// A payer contract asks for its own refund again, and for another
    /// wallet's, while it is being paid. It gets what it paid and no more.
    function test_a_payer_cannot_take_more_than_it_paid_by_reentering_its_refund() public {
        uint256 id = _round(address(plain), 50, 1 hours);
        _buyAsAttacker(id, 2);
        _buy(id, 3);
        _close();
        address payer = address(attacker);
        uint256 before = payer.balance;
        uint256 held = address(shoal).balance;

        // Its own refund, asked for again from inside: refused by the guard.
        bytes memory again = abi.encodeCall(Shoal.refund, (id, payer));
        attacker.arm(address(shoal), again, 0);
        shoal.refund(id, payer);
        assertTrue(attacker.fired(), "the attacker was never given control");
        assertFalse(attacker.ok(), "the call from inside went through");
        assertEq(attacker.ret(), abi.encodeWithSelector(Shoal.Reentered.selector));
        assertEq(payer.balance, before + 2 * SIZE);
        assertEq(address(shoal).balance, held - 2 * SIZE);
        assertEq(shoal.boughtBy(id, payer), 0);
        assertEq(shoal.boughtBy(id, alice), 3);

        // Asked for again afterwards, there is nothing left for it: its count
        // was set to zero before it was paid.
        attacker.arm(address(shoal), again, 0);
        attacker.fireNow();
        assertFalse(attacker.ok());
        assertEq(attacker.ret(), abi.encodeWithSelector(Shoal.NothingToRefund.selector));
        vm.expectRevert(Shoal.NothingToRefund.selector);
        shoal.refund(id, payer);
        assertEq(payer.balance, before + 2 * SIZE);

        // The other wallet's refund, sent by the attacker, pays that wallet.
        uint256 aliceBefore = alice.balance;
        attacker.arm(address(shoal), abi.encodeCall(Shoal.refund, (id, alice)), 0);
        attacker.fireNow();
        assertTrue(attacker.ok());
        assertEq(alice.balance, aliceBefore + 3 * SIZE);
        assertEq(payer.balance, before + 2 * SIZE);
        // Only the other rounds' money is left.
        assertEq(address(shoal).balance, held - 5 * SIZE);
    }

    /// The asset the tickets were paid in has a hook, which runs when a refund pays it back.
    function test_a_quote_asset_with_a_hook_cannot_reenter_during_a_refund() public {
        uint256 id = _quotedRound(50, 1 hours);
        address[KINDS] memory payers;
        for (uint256 kind; kind < KINDS; ++kind) {
            payers[kind] = address(uint160(0xA000 + kind));
            hooked.mint(payers[kind], 2 * SIZE);
            uint256[] memory c = _commitments(2);
            vm.startPrank(payers[kind]);
            hooked.approve(address(shoal), 2 * SIZE);
            shoal.buyTickets(id, c);
            vm.stopPrank();
        }
        _close();
        for (uint256 kind; kind < KINDS; ++kind) {
            _arm(kind);
            shoal.refund(id, payers[kind]);
            _assertRefused(kind);
            assertEq(hooked.balanceOf(payers[kind]), 2 * SIZE);
        }
        assertEq(hooked.balanceOf(address(shoal)), 0);
        _assertTheSameCallsGoThroughOutside();
    }

    /// A hostile quote asset asks for the same refund again while it is being
    /// paid. The wallet gets what it paid and the round ends empty.
    function test_a_hostile_quote_asset_cannot_make_a_refund_pay_twice() public {
        uint256 id = _quotedRound(50, 1 hours);
        _buyQuoted(id, 3);
        address other = address(0xA100);
        hooked.mint(other, 2 * SIZE);
        uint256[] memory c = _commitments(2);
        vm.startPrank(other);
        hooked.approve(address(shoal), 2 * SIZE);
        shoal.buyTickets(id, c);
        vm.stopPrank();
        _close();
        uint256 before = hooked.balanceOf(alice);

        attacker.arm(address(shoal), abi.encodeCall(Shoal.refund, (id, alice)), 0);
        shoal.refund(id, alice);
        assertTrue(attacker.fired(), "the attacker was never given control");
        assertFalse(attacker.ok(), "the call from inside went through");
        assertEq(attacker.ret(), abi.encodeWithSelector(Shoal.Reentered.selector));
        assertEq(hooked.balanceOf(alice), before + 3 * SIZE);
        assertEq(hooked.balanceOf(address(shoal)), 2 * SIZE);

        // The same for the other wallet's refund, asked for from inside this one's.
        attacker.arm(address(shoal), abi.encodeCall(Shoal.refund, (id, alice)), 0);
        shoal.refund(id, other);
        assertFalse(attacker.ok());
        assertEq(attacker.ret(), abi.encodeWithSelector(Shoal.Reentered.selector));
        assertEq(hooked.balanceOf(other), 2 * SIZE);
        assertEq(hooked.balanceOf(alice), before + 3 * SIZE);
        assertEq(hooked.balanceOf(address(shoal)), 0);
    }

    // ------------------------------------------- while buying tickets, and the buy

    /// The asset the tickets are paid in has a hook, which runs while a ticket is paid for.
    function test_a_quote_asset_with_a_hook_cannot_reenter_while_tickets_are_bought() public {
        uint256 id = _quotedRound(2, 3 hours);
        _close();
        for (uint256 kind; kind < KINDS; ++kind) {
            _arm(kind);
            _buyQuoted(id, 1);
            _assertRefused(kind);
            assertEq(shoal.roundOf(id).tickets, kind + 1);
        }
        _assertTheSameCallsGoThroughOutside();
    }

    /// OpenFour itself hands control away in the middle of the round's buy.
    function test_a_core_that_calls_back_cannot_reenter_during_the_buy() public {
        uint256[KINDS] memory ids;
        for (uint256 kind; kind < KINDS; ++kind) {
            ids[kind] = _round(address(plain), 2, 1 hours);
            _buy(ids[kind], 2);
        }
        _close();
        core.setHook(attacker);
        for (uint256 kind; kind < KINDS; ++kind) {
            _arm(kind);
            shoal.execute(ids[kind]);
            _assertRefused(kind);
            assertTrue(shoal.roundOf(ids[kind]).bought);
            assertEq(shoal.buying(), 0);
        }
        _assertTheSameCallsGoThroughOutside();
    }
}

// ----------------------------------------------------------------- boundaries

contract EdgesTest is Test {
    Shoal shoal;
    MockCore core;
    MockToken token;
    MockVerifier verifier;

    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address fresh = makeAddr("fresh");
    address runner = makeAddr("runner");

    uint256 constant SIZE = 0.01 ether;
    uint256 constant MIN_OUT = 5_000e18; // per ticket; the mock sells 10,000 per ticket
    uint256 nextCommitment = 1000;
    uint64 t0;
    uint64 commitEnd;
    uint64 executeEnd;

    function setUp() public {
        core = new MockCore();
        token = core.token();
        verifier = new MockVerifier();
        shoal = new Shoal(
            IOpenFourRegistry(address(new MockRegistry(address(core)))), ISemaphoreVerifier(address(verifier))
        );
        vm.deal(alice, 1_000 ether);
        vm.deal(bob, 1_000 ether);
        vm.deal(carol, 1_000 ether);
        t0 = uint64(vm.getBlockTimestamp());
        commitEnd = t0 + 1 hours;
        executeEnd = t0 + 2 hours;
    }

    // ---------------------------------------------------------------- helpers

    function _create(uint32 minT, uint32 maxT, uint32 perWallet, uint32 minWallets, address runner_)
        internal
        returns (uint256)
    {
        return shoal.createRound(
            Shoal.Terms(
                address(token),
                SIZE,
                MIN_OUT,
                minT,
                maxT,
                commitEnd,
                executeEnd,
                perWallet,
                minWallets,
                runner_,
                0,
                1,
                0
            ),
            new address[](0),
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

    function _state(uint256 id) internal view returns (uint8) {
        return uint8(shoal.stateOf(id));
    }

    // ------------------------------------------------------ the end of the sale

    function test_a_ticket_is_sold_in_the_last_second_of_the_sale_and_not_at_its_end() public {
        uint256 id = _create(2, 100, 0, 0, address(0));
        _buy(alice, id, 1);

        vm.warp(commitEnd - 1);
        assertEq(_state(id), uint8(Shoal.State.Open));
        _buy(bob, id, 1);
        assertEq(shoal.roundOf(id).tickets, 2);

        vm.warp(commitEnd);
        assertEq(_state(id), uint8(Shoal.State.Ready));
        uint256[] memory c = _commitments(1);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Ready));
        shoal.buyTickets{value: SIZE}(id, c);
        assertEq(shoal.roundOf(id).tickets, 2);
    }

    /// The ticket that would have saved the round comes one second late.
    function test_a_ticket_at_the_end_of_the_sale_cannot_save_a_round_that_is_one_short() public {
        uint256 id = _create(2, 100, 0, 0, address(0));
        _buy(alice, id, 1);
        vm.warp(commitEnd);
        uint256[] memory c = _commitments(1);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.buyTickets{value: SIZE}(id, c);
        // And the one ticket is paid back at once.
        uint256 before = alice.balance;
        shoal.refund(id, alice);
        assertEq(alice.balance, before + SIZE);
    }

    // ------------------------------------------------------- the buy's window

    function test_the_buy_is_refused_in_the_last_second_of_the_sale_and_made_at_its_end() public {
        uint256 id = _create(2, 100, 0, 0, address(0));
        _buy(alice, id, 3);

        vm.warp(commitEnd - 1);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Open));
        shoal.execute(id);
        // Nor is a ticket paid back while it can still be bought with.
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Open));
        shoal.refund(id, alice);

        vm.warp(commitEnd);
        shoal.execute(id);
        assertTrue(shoal.roundOf(id).bought);
        assertEq(token.balanceOf(address(shoal)), 30_000e18);
    }

    function test_the_buy_is_made_in_the_last_second_of_its_window() public {
        uint256 id = _create(2, 100, 0, 0, address(0));
        _buy(alice, id, 3);
        vm.warp(executeEnd - 1);
        assertEq(_state(id), uint8(Shoal.State.Ready));
        // Still not refundable: the buy can be made.
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Ready));
        shoal.refund(id, alice);
        shoal.execute(id);
        assertTrue(shoal.roundOf(id).bought);
        // A bought round stays bought after the window.
        vm.warp(executeEnd + 30 days);
        assertEq(_state(id), uint8(Shoal.State.Bought));
        shoal.claim(id, 0, _proof(id, 1, shoal.messageFor(1, fresh, address(0), 0, 0)), fresh, address(0), 0, 0);
        assertEq(token.balanceOf(fresh), 10_000e18);
    }

    function test_the_buy_is_refused_at_the_end_of_its_window_and_tickets_are_paid_back() public {
        uint256 id = _create(2, 100, 0, 0, address(0));
        _buy(alice, id, 3);
        vm.warp(executeEnd);
        assertEq(_state(id), uint8(Shoal.State.Failed));
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.execute(id);
        uint256 before = alice.balance;
        shoal.refund(id, alice);
        assertEq(alice.balance, before + 3 * SIZE);
        assertEq(address(shoal).balance, 0);
        assertEq(token.balanceOf(address(shoal)), 0);
    }

    // ----------------------------------------------------- the runner's time

    function test_the_runner_alone_buys_in_the_last_second_of_its_time_and_anyone_in_the_next() public {
        uint256 id = _create(2, 100, 0, 0, runner);
        _buy(alice, id, 3);
        uint256 openToAll = uint256(commitEnd) + shoal.RUNNER_TIME();
        assertEq(openToAll, uint256(commitEnd) + 5 minutes);

        vm.warp(openToAll - 1);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Shoal.RunnerOnly.selector, openToAll));
        shoal.execute(id);
        assertFalse(shoal.roundOf(id).bought);

        // The runner could, in that same second.
        uint256 snap = vm.snapshotState();
        vm.prank(runner);
        shoal.execute(id);
        assertTrue(shoal.roundOf(id).bought);
        vm.revertToState(snap);
        assertFalse(shoal.roundOf(id).bought);

        vm.warp(openToAll);
        vm.prank(bob);
        shoal.execute(id);
        assertTrue(shoal.roundOf(id).bought);
    }

    function test_the_runner_buys_in_the_first_second_after_the_sale() public {
        uint256 id = _create(2, 100, 0, 0, runner);
        _buy(alice, id, 3);
        vm.warp(commitEnd);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(Shoal.RunnerOnly.selector, uint256(commitEnd) + 5 minutes));
        shoal.execute(id);
        vm.prank(runner);
        shoal.execute(id);
        assertTrue(shoal.roundOf(id).bought);
    }

    /// With the shortest window a round may have, the runner's time leaves
    /// everyone else exactly the other five minutes, to the second.
    function test_the_shortest_window_still_leaves_time_after_the_runner() public {
        uint256 id = shoal.createRound(
            Shoal.Terms(
                address(token), SIZE, MIN_OUT, 2, 100, commitEnd, commitEnd + 10 minutes, 0, 0, runner, 0, 1, 0
            ),
            new address[](0),
            new uint256[](0)
        );
        _buy(alice, id, 2);
        vm.warp(commitEnd + 10 minutes - 1);
        vm.prank(bob);
        shoal.execute(id);
        assertTrue(shoal.roundOf(id).bought);
    }

    // --------------------------------------------- the times a round may have

    function test_a_round_takes_the_shortest_and_longest_times_and_nothing_past_them() public {
        address t = address(token);
        uint64 nowT = t0;
        // The sale: from the next second to thirty days from now.
        vm.expectRevert(Shoal.BadTimes.selector);
        shoal.createRound(
            Shoal.Terms(t, SIZE, MIN_OUT, 2, 10, nowT, nowT + 1 hours, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        shoal.createRound(
            Shoal.Terms(t, SIZE, MIN_OUT, 2, 10, nowT + 1, nowT + 1 hours, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        shoal.createRound(
            Shoal.Terms(t, SIZE, MIN_OUT, 2, 10, nowT + 30 days, nowT + 31 days, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        vm.expectRevert(Shoal.BadTimes.selector);
        shoal.createRound(
            Shoal.Terms(t, SIZE, MIN_OUT, 2, 10, nowT + 30 days + 1, nowT + 31 days, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        // The buy's window: ten minutes to seven days.
        vm.expectRevert(Shoal.BadTimes.selector);
        shoal.createRound(
            Shoal.Terms(t, SIZE, MIN_OUT, 2, 10, commitEnd, commitEnd + 10 minutes - 1, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        shoal.createRound(
            Shoal.Terms(t, SIZE, MIN_OUT, 2, 10, commitEnd, commitEnd + 10 minutes, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        shoal.createRound(
            Shoal.Terms(t, SIZE, MIN_OUT, 2, 10, commitEnd, commitEnd + 7 days, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        vm.expectRevert(Shoal.BadTimes.selector);
        shoal.createRound(
            Shoal.Terms(t, SIZE, MIN_OUT, 2, 10, commitEnd, commitEnd + 7 days + 1, 0, 0, address(0), 0, 1, 0),
            new address[](0),
            new uint256[](0)
        );
        assertEq(shoal.roundCount(), 4);
    }

    // ------------------------------------------------------- the largest round

    /// The most tickets the contract allows, 4,095: sold in full, bought, and
    /// every one of them claimed. With the empty first leaf the tree holds
    /// 4,096 leaves at depth 12, the depth the proofs are made for.
    function test_the_largest_round_fills_buys_and_pays_out_every_ticket() public {
        // Thousands of calls in one test: more gas than one test is given, though no single call is large.
        vm.pauseGasMetering();
        uint32 max = shoal.MAX_TICKETS();
        assertEq(max, 4_095);
        vm.expectRevert(Shoal.BadTicketCount.selector);
        _create(2, max + 1, 0, 0, address(0));
        uint256 id = _create(max, max, 0, 0, address(0));

        uint256 perCall = shoal.MAX_TICKETS_PER_CALL();
        uint256 left = max;
        address[3] memory buyers = [alice, bob, carol];
        for (uint256 call; left != 0; ++call) {
            uint256 n = left < perCall ? left : perCall;
            // One short of full, the round is still one short of its least.
            if (left == n) {
                (, uint256 depthBefore, uint256 sizeBefore) = shoal.treeOf(id);
                assertEq(sizeBefore, uint256(max) + 1 - n);
                assertEq(depthBefore, 12);
            }
            _buy(buyers[call % 3], id, n);
            left -= n;
        }
        Shoal.Round memory r = shoal.roundOf(id);
        assertEq(r.tickets, max);
        assertEq(r.wallets, 3);
        (, uint256 depth, uint256 size) = shoal.treeOf(id);
        assertEq(size, 4_096);
        assertEq(depth, 12);
        assertEq(address(shoal).balance, uint256(max) * SIZE);
        assertEq(shoal.ticketsOf(id, 0, 5_000).length, max);
        assertEq(shoal.payerOf(id, max - 1), buyers[(uint256(max) / perCall) % 3]);

        // Not one more.
        uint256[] memory c = _commitments(1);
        vm.prank(alice);
        vm.expectRevert(Shoal.RoundFull.selector);
        shoal.buyTickets{value: SIZE}(id, c);

        vm.warp(commitEnd);
        shoal.execute(id);
        r = shoal.roundOf(id);
        assertTrue(r.bought);
        assertEq(r.tokensPerTicket, 10_000e18);
        assertEq(r.backPerTicket, 0);
        assertEq(token.balanceOf(address(shoal)), uint256(max) * 10_000e18);
        assertEq(address(shoal).balance, 0);

        for (uint256 n = 1; n <= max; ++n) {
            shoal.claim(id, 0, _proof(id, n, shoal.messageFor(1, fresh, address(0), 0, 0)), fresh, address(0), 0, 0);
        }
        assertEq(shoal.roundOf(id).spent, max);
        assertEq(token.balanceOf(fresh), uint256(max) * 10_000e18);
        assertEq(token.balanceOf(address(shoal)), 0);
    }

    /// The largest round that fails pays every ticket back.
    function test_the_largest_round_pays_every_ticket_back_if_the_buy_is_not_made() public {
        // Thousands of calls in one test: more gas than one test is given, though no single call is large.
        vm.pauseGasMetering();
        uint32 max = shoal.MAX_TICKETS();
        uint256 id = _create(max, max, 0, 0, address(0));
        uint256 left = max;
        while (left != 0) {
            uint256 n = left < 32 ? left : 32;
            _buy(alice, id, n);
            left -= n;
        }
        vm.warp(executeEnd);
        assertEq(_state(id), uint8(Shoal.State.Failed));
        uint256 before = alice.balance;
        shoal.refund(id, alice);
        assertEq(alice.balance, before + uint256(max) * SIZE);
        assertEq(shoal.roundOf(id).spent, max);
        assertEq(address(shoal).balance, 0);
    }

    // --------------------------------- a gift in a round paid in another asset

    /// The contract does carry a gift of coin with a claim from a round whose
    /// tickets were paid in another asset: the share in the token, what the
    /// buy left over in the asset, and the gift in the native coin.
    function test_a_claim_from_a_round_paid_in_another_asset_carries_a_gift_of_coin() public {
        MockToken usd = new MockToken();
        core.setQuote(address(usd));
        usd.mint(alice, 1_000 ether);
        vm.prank(alice);
        usd.approve(address(shoal), type(uint256).max);
        core.setStock(20_000e18); // half of what four tickets could buy
        uint256 id = _create(2, 100, 0, 0, address(0));
        assertEq(shoal.roundOf(id).quote, address(usd));
        uint256[] memory c = _commitments(4);
        vm.prank(alice);
        shoal.buyTickets(id, c);
        vm.warp(commitEnd);
        shoal.execute(id);
        Shoal.Round memory r = shoal.roundOf(id);
        assertEq(r.tokensPerTicket, 5_000e18);
        assertEq(r.backPerTicket, SIZE / 2);

        uint256 gift = 0.002 ether;
        uint256 fee = r.tokensPerTicket / 20;
        address rel = makeAddr("rel");
        vm.deal(rel, 1 ether);
        Shoal.Proof memory p = _proof(id, 1, shoal.messageFor(1, fresh, rel, fee, gift));

        // The sender cannot keep the gift, or part of it.
        vm.prank(rel);
        vm.expectRevert(Shoal.WrongValue.selector);
        shoal.claim(id, 0, p, fresh, rel, fee, gift);
        vm.prank(rel);
        vm.expectRevert(Shoal.WrongValue.selector);
        shoal.claim{value: gift - 1}(id, 0, p, fresh, rel, fee, gift);

        vm.prank(rel);
        shoal.claim{value: gift}(id, 0, p, fresh, rel, fee, gift);
        assertEq(fresh.balance, gift, "the gift of coin");
        assertEq(usd.balanceOf(fresh), SIZE / 2, "what the buy left over, in the asset");
        assertEq(token.balanceOf(fresh), r.tokensPerTicket - fee, "the share");
        assertEq(token.balanceOf(rel), fee);
        assertEq(rel.balance, 1 ether - gift);
        assertEq(address(shoal).balance, 0);

        // Also with nothing left over in the asset to go with it.
        shoal.claim(id, 0, _proof(id, 2, shoal.messageFor(1, fresh, address(0), 0, 0)), fresh, address(0), 0, 0);
        address other = makeAddr("other");
        vm.prank(rel);
        shoal.claim{value: 1}(
            id, 0, _proof(id, 3, shoal.messageFor(1, other, address(0), 0, 1)), other, address(0), 0, 1
        );
        assertEq(other.balance, 1);
    }

    // -------------------------------------------------------- the wallet floor

    /// A round with exactly its least tickets but one wallet short of its
    /// least wallets is not bought, at any time, and pays every ticket back.
    /// The same round with one ticket moved to a third wallet is bought.
    function test_enough_tickets_from_one_wallet_too_few_fails_and_pays_everything_back() public {
        // At least 6 tickets from at least 3 wallets, at most 3 tickets a wallet.
        uint256 id = _create(6, 100, 3, 3, address(0));
        _buy(alice, id, 3);
        _buy(bob, id, 2);
        uint256 snap = vm.snapshotState();

        _buy(bob, id, 1);
        Shoal.Round memory r = shoal.roundOf(id);
        assertEq(r.tickets, r.minTickets);
        assertEq(r.wallets, r.minWallets - 1);

        vm.warp(commitEnd);
        assertEq(_state(id), uint8(Shoal.State.Failed));
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.execute(id);
        vm.warp(executeEnd - 1);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.execute(id);
        // A wallet cannot join late to save it.
        uint256[] memory c = _commitments(1);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(Shoal.WrongState.selector, Shoal.State.Failed));
        shoal.buyTickets{value: SIZE}(id, c);

        uint256 aliceBefore = alice.balance;
        uint256 bobBefore = bob.balance;
        shoal.refund(id, alice);
        shoal.refund(id, bob);
        assertEq(alice.balance, aliceBefore + 3 * SIZE);
        assertEq(bob.balance, bobBefore + 3 * SIZE);
        assertEq(address(shoal).balance, 0);
        assertEq(token.balanceOf(address(shoal)), 0);
        assertFalse(shoal.roundOf(id).bought);

        // The other way: the sixth ticket comes from a third wallet.
        vm.revertToState(snap);
        _buy(carol, id, 1);
        r = shoal.roundOf(id);
        assertEq(r.tickets, r.minTickets);
        assertEq(r.wallets, r.minWallets);
        vm.warp(commitEnd);
        assertEq(_state(id), uint8(Shoal.State.Ready));
        shoal.execute(id);
        assertTrue(shoal.roundOf(id).bought);
    }
}
