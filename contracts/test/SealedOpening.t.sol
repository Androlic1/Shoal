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

    function openerOf(uint256 id) external view returns (address, address) {
        return (tokenOf[id], creatorOf[id]);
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
        impl = new SealedOpening();
        rounds = new RoundsStub();
        module = _copy();
        module.init(TOKEN, CORE, _params(address(rounds), OPENER, SEALED_FOR), "1.0.0");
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

    function _params(address shoal, address opener, uint64 sealedFor) internal pure returns (bytes memory) {
        return abi.encode(SealedOpening.Params(shoal, opener, sealedFor));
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
        assertEq(module.getInitParams(), _params(address(rounds), OPENER, SEALED_FOR));
        vm.expectRevert("SealedOpening: initialized");
        module.init(TOKEN, CORE, _params(address(rounds), OPENER, SEALED_FOR), "1.0.0");
    }

    function test_the_implementation_cannot_be_initialized() public {
        vm.expectRevert("SealedOpening: initialized");
        impl.init(TOKEN, CORE, _params(address(rounds), OPENER, SEALED_FOR), "1.0.0");
    }

    function test_init_refuses_bad_settings() public {
        SealedOpening m = _copy();
        vm.expectRevert("SealedOpening: shoal is not a contract");
        m.init(TOKEN, CORE, _params(address(0x1234), OPENER, SEALED_FOR), "1");
        vm.expectRevert("SealedOpening: zero opener");
        m.init(TOKEN, CORE, _params(address(rounds), address(0), SEALED_FOR), "1");
        vm.expectRevert("SealedOpening: bad sealed time");
        m.init(TOKEN, CORE, _params(address(rounds), OPENER, 0), "1");
        vm.expectRevert("SealedOpening: bad sealed time");
        m.init(TOKEN, CORE, _params(address(rounds), OPENER, 14 days + 1), "1");
        vm.expectRevert("SealedOpening: zero address");
        m.init(TOKEN, address(0), _params(address(rounds), OPENER, SEALED_FOR), "1");
        m.init(TOKEN, CORE, _params(address(rounds), OPENER, 14 days), "1");
    }

    function test_descriptor_is_stable() public view {
        (bytes8 id, string memory tag, string memory version) = module.descriptor();
        assertEq(tag, "module.trade.shoal_sealed_opening");
        assertEq(id, bytes8(keccak256(bytes(tag))));
        assertEq(version, "1.0.0");
    }

    function test_schema_matches_the_params() public view {
        ModuleEncodeSchema memory s = module.moduleEncodeSchema();
        assertEq(s.kind, "trade");
        assertEq(s.params.length, 3);
        assertEq(s.params[0].abiType, "address");
        assertEq(s.params[1].abiType, "address");
        assertEq(s.params[2].abiType, "uint64");
        // Encoded as one tuple of those types, the way OpenFour's tools do, it decodes to the params.
        bytes memory raw = abi.encode(address(rounds), OPENER, SEALED_FOR);
        SealedOpening.Params memory p = abi.decode(raw, (SealedOpening.Params));
        assertEq(p.shoal, address(rounds));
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

    function test_selling_is_never_blocked() public view {
        assertTrue(module.evaluate(_ctx(STRANGER, false, 0)).allowed);
    }

    function testFuzz_only_the_opening_round_passes_the_seal(address trader, uint256 buying, uint64 elapsed) public {
        elapsed = uint64(bound(elapsed, 0, SEALED_FOR - 1));
        buying = bound(buying, 0, 4);
        rounds.setBuying(buying);
        vm.warp(block.timestamp + elapsed);
        bool allowed = module.evaluate(_ctx(trader, true, 0)).allowed;
        assertEq(allowed, trader == address(rounds) && buying == 1);
    }
}
