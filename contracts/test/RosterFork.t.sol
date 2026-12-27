// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Shoal} from "../src/Shoal.sol";
import {Rosters} from "../src/Rosters.sol";
import {SealedOpening} from "../src/SealedOpening.sol";
import {IOpenFourRegistry, IOpenFourCore} from "../src/interfaces/IOpenFour.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {MockVerifier} from "./mocks/Mocks.sol";
import {ModuleMeta, Preset, InitParams, CreateArgs, IRegistryAdmin, ICoreAdmin} from "./SealedFork.t.sol";

/// A launch bound to a roster, on a local copy of BNB Chain with the live
/// OpenFour: the official Core asks the module inside the round's buy, and
/// the buy goes through only with the roster's list. The proof verifier is a
/// stand-in here, so that twelve members need no real proofs; invitation
/// proofs are checked for real in Proofs.t.sol. Runs when BSC_RPC_URL is set.
contract RosterForkTest is Test {
    address constant REGISTRY = 0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94;
    bytes32 constant KEY = keccak256("module.trade.shoal_sealed_opening_v5");
    uint256 constant PRESET = 880_000_000_002;
    uint256 constant SIZE = 0.002 ether;

    Shoal shoal;
    Rosters rosters;
    ICoreAdmin core;
    address token;
    SealedOpening module;
    bool on;
    uint256 signerKey;
    uint256 roster;
    uint256[] codes;

    address opener = makeAddr("opener");
    address keeper = makeAddr("keeper");

    function setUp() public {
        string memory rpc = vm.envOr("BSC_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        on = true;
        vm.createSelectFork(rpc);
        address live = vm.envOr("FORK_TOKEN", vm.envOr("TOKEN", address(0)));
        core = ICoreAdmin(IOpenFourRegistry(REGISTRY).openFourCore());
        shoal = new Shoal(IOpenFourRegistry(REGISTRY), ISemaphoreVerifier(address(new MockVerifier())));
        rosters = new Rosters();

        // A roster of twelve members, kept by someone who is not the opener.
        vm.startPrank(keeper);
        roster = rosters.create("Early members");
        for (uint256 i; i < 12; ++i) {
            codes.push(uint256(keccak256(abi.encode("member", i))) >> 8);
        }
        rosters.add(roster, codes);
        vm.stopPrank();

        InitParams memory init;
        uint256 basePreset;
        (,, basePreset,,,, init.maxSupply, init.saleAmount, init.raiseAmount,,,,,,,,,,,) =
            IOpenFourCore(address(core)).tokens(live);
        IRegistryAdmin registry = IRegistryAdmin(REGISTRY);
        Preset memory p = registry.getPreset(basePreset);
        p.id = PRESET;
        p.name = "Shoal sealed opening";
        p.tradeModuleId = KEY;
        p.active = true;
        p.createEnabled = true;
        vm.startPrank(registry.owner());
        registry.upsertModule(
            KEY,
            address(new SealedOpening(address(shoal), address(rosters))),
            3,
            ModuleMeta(KEY, "1.0.0", p.name, "", address(this), 0),
            true
        );
        registry.upsertPreset(p);
        vm.stopPrank();

        address signer;
        (signer, signerKey) = makeAddrAndKey("signer");
        vm.prank(core.owner());
        core.setSigner(signer);

        init.name = "Reef";
        init.symbol = "REEF";
        init.quoteAsset = IOpenFourCore(address(core)).wrappedNative();
        init.tradeParams = abi.encode(SealedOpening.Params(opener, 1 days, roster));
        bytes memory args = abi.encode(CreateArgs(1, PRESET, block.timestamp + 1 hours, 0, 0, false, address(0), init));
        bytes32 digest = keccak256(abi.encodePacked("createOpenFourToken", block.chainid, opener, keccak256(args)));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(signerKey, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest)));
        vm.prank(opener);
        token = core.createToken(args, abi.encodePacked(r, s, v));
        (,,,,,,,,,,,, address tradeModule,,,,,,,) = IOpenFourCore(address(core)).tokens(token);
        module = SealedOpening(tradeModule);
    }

    /// The opener's round with the roster's list: ten wallets needed, two tickets a wallet against twenty.
    function _round() internal returns (uint256 id) {
        vm.prank(opener);
        id = shoal.createRound(
            Shoal.Terms(
                token,
                SIZE,
                1,
                20,
                100,
                uint64(block.timestamp + 1 hours),
                uint64(block.timestamp + 2 hours),
                2,
                10,
                address(0),
                0,
                2,
                1 hours
            ),
            new address[](0),
            codes
        );
    }

    /// Member `i` takes two tickets from a wallet of their own choosing.
    function _join(uint256 id, uint256 i) internal {
        address who = address(uint160(uint256(keccak256(abi.encode("wallet", id, i)))));
        uint256[] memory c = new uint256[](2);
        c[0] = uint256(keccak256(abi.encode(who, uint256(0)))) >> 8;
        c[1] = uint256(keccak256(abi.encode(who, uint256(1)))) >> 8;
        Shoal.Proof memory p;
        (p.merkleTreeRoot, p.merkleTreeDepth,) = shoal.invitationTreeOf(id);
        p.nullifier = uint256(keccak256(abi.encode("mark", id, i)));
        p.message = shoal.invitationMessage(who, c);
        p.scope = shoal.invitationScope(id);
        vm.deal(who, 2 * SIZE);
        vm.prank(who);
        shoal.buyTicketsInvited{value: 2 * SIZE}(id, c, p);
    }

    function test_fork_a_launch_bound_to_a_roster_opens_with_the_rosters_members() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        assertEq(module.roster(), roster);
        uint256 id = _round();
        // A wallet that is on no list cannot take a ticket.
        address outsider = makeAddr("outsider");
        vm.deal(outsider, SIZE);
        uint256[] memory one = new uint256[](1);
        one[0] = 4242;
        vm.prank(outsider);
        vm.expectRevert(Shoal.NotInvited.selector);
        shoal.buyTickets{value: SIZE}(id, one);

        vm.prank(opener);
        module.nameOpeningRound(id);
        assertEq(module.rosterRoot(), rosters.rootOf(roster));
        for (uint256 i; i < 10; ++i) {
            _join(id, i);
        }
        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        assertTrue(module.opened());
        assertTrue(shoal.roundOf(id).bought);
    }

    function test_fork_a_code_added_after_naming_keeps_the_round_from_buying() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        uint256 id = _round();
        vm.prank(opener);
        module.nameOpeningRound(id);
        for (uint256 i; i < 10; ++i) {
            _join(id, i);
        }
        // The opener adds a code of their own, and a wallet takes tickets with it.
        uint256[] memory own = new uint256[](1);
        own[0] = uint256(keccak256("the opener's own")) >> 8;
        vm.prank(opener);
        shoal.invitePrivately(id, own);
        _join(id, 99);
        vm.warp(block.timestamp + 1 hours);
        // The Core refuses the round's buy, so the round cannot be run.
        vm.expectRevert();
        shoal.execute(id);
        assertFalse(module.opened());
        // When the time for the buy has run out, every ticket is paid back.
        vm.warp(block.timestamp + 1 hours + 1);
        address first = address(uint160(uint256(keccak256(abi.encode("wallet", id, uint256(0))))));
        shoal.refund(id, first);
        assertEq(first.balance, 2 * SIZE);
    }

    function test_fork_a_round_with_another_list_cannot_be_named() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        codes.push(uint256(keccak256("the opener's own")) >> 8);
        uint256 id = _round();
        (uint256 root,,) = shoal.invitationTreeOf(id);
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(SealedOpening.OpeningRoundIsNotTheRoster.selector, roster, root));
        module.nameOpeningRound(id);
    }
}
