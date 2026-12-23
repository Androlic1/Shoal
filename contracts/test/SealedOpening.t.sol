// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {SealedOpening} from "../src/SealedOpening.sol";
import {OpenFourTypes, ModuleEncodeSchema} from "../src/interfaces/IOpenFourModule.sol";

/// Stands in for Shoal: says which round is buying and who opened it.
contract RoundsStub {
    uint256 public buying;
    mapping(uint256 => address) public tokenOf;
    mapping(uint256 => address) public creatorOf;

    function set(uint256 id, address token, address creator) external {
        tokenOf[id] = token;
        creatorOf[id] = creator;
    }

    function setBuying(uint256 id) external {
        buying = id;
    }

    mapping(address => mapping(address => bool)) public opened;

    function setOpened(address token, address creator) external {
        opened[token][creator] = true;
    }

    function openerOf(uint256 id) external view returns (address, address) {
        return (tokenOf[id], creatorOf[id]);
    }
}

/// A Shoal that cannot be read: one call fails, the other answers with too little.
contract BrokenRounds {
    bool public failBuying;

    function setFailBuying(bool on) external {
        failBuying = on;
    }

    function buying() external view returns (uint256) {
        require(!failBuying, "down");
        return 1;
    }

    function opened(address, address) external view returns (bool) {
        require(!failBuying, "down");
        return false;
    }

    function openerOf(uint256) external pure {
        assembly {
            mstore(0, 1)
            return(0, 0x20) // one word where two are expected
        }
    }
}

contract SealedOpeningTest is Test {
    SealedOpening impl;
    SealedOpening module;
    RoundsStub rounds;

    address constant TOKEN = address(0x7070);
    address constant CORE = address(0xC0DE);
    address constant OPENER = address(0x0BE1);
    address constant STRANGER = address(0x5A5A);
    uint64 constant SEALED_FOR = 1 days;

    function setUp() public {
        vm.warp(1_800_000_000);
        rounds = new RoundsStub();
        impl = new SealedOpening(address(rounds));
        module = _copy();
        module.init(TOKEN, CORE, _params(OPENER, SEALED_FOR), "1.0.0");
        rounds.set(1, TOKEN, OPENER);
        rounds.set(2, TOKEN, STRANGER);
        rounds.set(3, address(0xBEEF), OPENER);
    }

    /// A minimal proxy, as OpenFour makes one copy of a module per token.
    function _copy() internal returns (SealedOpening m) {
        bytes memory code = abi.encodePacked(
            hex"3d602d80600a3d3981f3363d3d373d3d3d363d73", address(impl), hex"5af43d82803e903d91602b57fd5bf3"
        );
        address a;
        assembly {
            a := create(0, add(code, 0x20), mload(code))
        }
        m = SealedOpening(a);
    }

    function _params(address opener, uint64 sealedFor) internal pure returns (bytes memory) {
        return abi.encode(SealedOpening.Params(opener, sealedFor));
    }

    function _ctx(address trader, bool isBuy, uint256 raised)
        internal
        view
        returns (OpenFourTypes.TradeContext memory c)
    {
        c.token = TOKEN;
        c.trader = trader;
        c.amount = 1e18;
        c.isBuy = isBuy;
        c.timestamp = block.timestamp;
        c.blockNumber = block.number;
        c.totalRaised = raised;
    }

    function _refused(OpenFourTypes.TradeResult memory r) internal view {
        assertFalse(r.allowed);
        assertEq(
            r.revertData,
            abi.encodeWithSelector(SealedOpening.SealedUntilTheOpeningRound.selector, module.sealedUntil())
        );
    }

    function test_init_binds_and_cannot_be_repeated() public {
        assertEq(module.boundToken(), TOKEN);
        assertEq(module.fourCore(), CORE);
        assertEq(module.shoal(), address(rounds));
        assertEq(module.opener(), OPENER);
        assertEq(module.sealedUntil(), block.timestamp + SEALED_FOR);
        assertEq(module.getInitParams(), _params(OPENER, SEALED_FOR));
        vm.expectRevert("SealedOpening: initialized");
        module.init(TOKEN, CORE, _params(OPENER, SEALED_FOR), "1.0.0");
    }

    function test_the_implementation_cannot_be_initialized() public {
        vm.expectRevert("SealedOpening: initialized");
        impl.init(TOKEN, CORE, _params(OPENER, SEALED_FOR), "1.0.0");
    }

    function test_init_refuses_bad_settings() public {
        SealedOpening m = _copy();
        vm.expectRevert("SealedOpening: zero opener");
        m.init(TOKEN, CORE, _params(address(0), SEALED_FOR), "1");
        vm.expectRevert("SealedOpening: bad sealed time");
        m.init(TOKEN, CORE, _params(OPENER, 0), "1");
        vm.expectRevert("SealedOpening: bad sealed time");
        m.init(TOKEN, CORE, _params(OPENER, 14 days + 1), "1");
        vm.expectRevert("SealedOpening: zero address");
        m.init(TOKEN, address(0), _params(OPENER, SEALED_FOR), "1");
        m.init(TOKEN, CORE, _params(OPENER, 14 days), "1");
    }

    function test_descriptor_is_stable() public view {
        (bytes8 id, string memory tag, string memory version) = module.descriptor();
        assertEq(tag, "module.trade.shoal_sealed_opening_v2");
        assertEq(id, bytes8(keccak256(bytes(tag))));
        assertEq(version, "1.0.0");
    }

    function test_schema_matches_the_params() public view {
        ModuleEncodeSchema memory s = module.moduleEncodeSchema();
        assertEq(s.kind, "trade");
        assertEq(s.params.length, 2);
        assertEq(s.params[0].abiType, "address");
        assertEq(s.params[1].abiType, "uint64");
        // Encoded as one tuple of those types, the way OpenFour's tools do, it decodes to the params.
        bytes memory raw = abi.encode(OPENER, SEALED_FOR);
        SealedOpening.Params memory p = abi.decode(raw, (SealedOpening.Params));
        assertEq(p.opener, OPENER);
        assertEq(p.sealedFor, SEALED_FOR);
    }

    function test_wrong_token_is_rejected() public {
        OpenFourTypes.TradeContext memory c = _ctx(STRANGER, true, 0);
        c.token = address(0xBAD);
        vm.expectRevert("SealedOpening: wrong token");
        module.evaluate(c);
    }

    function test_nobody_buys_while_sealed() public view {
        _refused(module.evaluate(_ctx(STRANGER, true, 0)));
        _refused(module.evaluate(_ctx(OPENER, true, 0)));
        // Shoal itself, when no round is buying.
        _refused(module.evaluate(_ctx(address(rounds), true, 0)));
    }

    function test_the_openers_round_buys_while_sealed() public {
        rounds.setBuying(1);
        OpenFourTypes.TradeResult memory r = module.evaluate(_ctx(address(rounds), true, 0));
        assertTrue(r.allowed);
        assertEq(r.maxAmount, type(uint256).max);
        assertEq(r.revertData.length, 0);
        // Others are still refused in that same moment.
        _refused(module.evaluate(_ctx(STRANGER, true, 0)));
    }

    function test_a_round_by_someone_else_cannot_open_the_launch() public {
        rounds.setBuying(2);
        _refused(module.evaluate(_ctx(address(rounds), true, 0)));
    }

    function test_the_openers_round_for_another_token_does_not_count() public {
        rounds.setBuying(3);
        _refused(module.evaluate(_ctx(address(rounds), true, 0)));
    }

    function test_open_to_all_once_the_round_has_bought() public view {
        assertTrue(module.evaluate(_ctx(STRANGER, true, 1)).allowed);
        assertFalse(module.isSealed(1, block.timestamp));
    }

    function test_opens_by_itself_when_the_time_runs_out() public {
        vm.warp(module.sealedUntil() - 1);
        _refused(module.evaluate(_ctx(STRANGER, true, 0)));
        vm.warp(module.sealedUntil());
        assertTrue(module.evaluate(_ctx(STRANGER, true, 0)).allowed);
    }

    function testFuzz_only_the_opening_round_passes_the_seal(address trader, uint256 buying, uint64 elapsed) public {
        elapsed = uint64(bound(elapsed, 0, SEALED_FOR - 1));
        buying = bound(buying, 0, 4);
        rounds.setBuying(buying);
        vm.warp(block.timestamp + elapsed);
        bool allowed = module.evaluate(_ctx(trader, true, 0)).allowed;
        assertEq(allowed, trader == address(rounds) && buying == 1);
    }

    function test_the_module_is_tied_to_one_shoal() public {
        assertEq(module.shoal(), address(rounds));
        assertEq(impl.shoal(), address(rounds));
        vm.expectRevert("SealedOpening: shoal is not a contract");
        new SealedOpening(address(0x1234));
        // Another contract that says "my round is buying" is just another trader.
        RoundsStub lookalike = new RoundsStub();
        lookalike.set(1, TOKEN, OPENER);
        lookalike.setBuying(1);
        _refused(module.evaluate(_ctx(address(lookalike), true, 0)));
    }

    function test_nobody_sells_while_sealed() public {
        _refused(module.evaluate(_ctx(STRANGER, false, 0)));
        _refused(module.evaluate(_ctx(OPENER, false, 0)));
        rounds.setBuying(1);
        // Not even Shoal in the middle of the opening buy: only its buy passes.
        _refused(module.evaluate(_ctx(address(rounds), false, 0)));
        // Once the round has bought, or the time is out, sells pass like buys.
        assertTrue(module.evaluate(_ctx(STRANGER, false, 1)).allowed);
        vm.warp(block.timestamp + SEALED_FOR);
        assertTrue(module.evaluate(_ctx(STRANGER, false, 0)).allowed);
    }

    function test_a_shoal_that_cannot_be_read_opens_nothing() public {
        BrokenRounds broken = new BrokenRounds();
        impl = new SealedOpening(address(broken));
        SealedOpening m = _copy();
        m.init(TOKEN, CORE, _params(OPENER, SEALED_FOR), "1");

        // A malformed answer about the round fails the trade.
        vm.expectRevert();
        m.evaluate(_ctx(address(broken), true, 0));
        // A failing call fails the trade.
        broken.setFailBuying(true);
        vm.expectRevert(bytes("down"));
        m.evaluate(_ctx(address(broken), true, 0));
        // Nobody else gets in either: with Shoal down their trade fails too.
        vm.expectRevert(bytes("down"));
        m.evaluate(_ctx(STRANGER, true, 0));
        broken.setFailBuying(false);
        assertFalse(m.evaluate(_ctx(STRANGER, true, 0)).allowed);
        // The launch cannot stay shut: when the time is out, Shoal is not asked at all.
        vm.warp(block.timestamp + SEALED_FOR);
        assertTrue(m.evaluate(_ctx(STRANGER, true, 0)).allowed);
        assertTrue(m.evaluate(_ctx(address(broken), true, 0)).allowed);
    }

    function test_a_launch_stays_open_once_its_round_has_bought() public {
        // The round has bought, then every buyer sold back: nothing is raised again.
        rounds.setOpened(TOKEN, OPENER);
        assertTrue(module.evaluate(_ctx(STRANGER, true, 0)).allowed);
        assertTrue(module.evaluate(_ctx(STRANGER, false, 0)).allowed);
    }

    function test_a_round_for_another_token_or_by_someone_else_does_not_open_it() public {
        rounds.setOpened(address(0xBEEF), OPENER);
        rounds.setOpened(TOKEN, STRANGER);
        _refused(module.evaluate(_ctx(STRANGER, true, 0)));
    }

    function testFuzz_only_the_opening_buy_passes_a_sealed_launch(
        address trader,
        bool isBuy,
        uint256 buyingId,
        uint256 raised,
        uint64 elapsed
    ) public {
        buyingId = bound(buyingId, 0, 4);
        elapsed = uint64(bound(elapsed, 0, 30 days));
        rounds.setBuying(buyingId);
        vm.warp(block.timestamp + elapsed);
        bool isSealed = raised == 0 && elapsed < SEALED_FOR;
        bool openingBuy = isBuy && trader == address(rounds) && buyingId == 1;
        assertEq(module.evaluate(_ctx(trader, isBuy, raised)).allowed, !isSealed || openingBuy);
    }
}
