// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {Shoal} from "../src/Shoal.sol";
import {SealedOpening} from "../src/SealedOpening.sol";
import {IOpenFourRegistry, IOpenFourCore} from "../src/interfaces/IOpenFour.sol";
import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {SemaphoreVerifier} from "@semaphore-protocol/contracts/base/SemaphoreVerifier.sol";

struct ModuleMeta {
    bytes32 moduleId;
    string version;
    string name;
    string description;
    address author;
    uint16 feeShareBps;
}

struct Preset {
    uint256 id;
    string name;
    string description;
    string version;
    bool active;
    bool createEnabled;
    address validator;
    bytes32 tokenModuleId;
    bytes32 vaultModuleId;
    bytes32 curveModuleId;
    bytes32 tradeModuleId;
    bytes32 migrateModuleId;
    bytes32 tokenImplId;
    bytes32 customDataId;
    address author;
}

struct InitParams {
    string name;
    string symbol;
    string tokenUri;
    uint256 maxSupply;
    uint256 saleAmount;
    uint256 raiseAmount;
    address quoteAsset;
    bytes32 tokenSalt;
    bytes tokenParams;
    bytes vaultParams;
    bytes curveParams;
    bytes tradeParams;
    bytes migrateParams;
    bytes customDataParams;
}

struct CreateArgs {
    uint256 requestId;
    uint256 presetId;
    uint256 validTimestamp;
    uint256 createFee;
    uint256 presaleQuote;
    bool antiSniperEnabled;
    address partner;
    InitParams initParams;
}

interface IRegistryAdmin {
    function owner() external view returns (address);
    function getPreset(uint256 presetId) external view returns (Preset memory);
    function upsertModule(
        bytes32 moduleKey,
        address implementation,
        uint8 kind,
        ModuleMeta calldata metadata,
        bool active
    ) external;
    function upsertPreset(Preset calldata preset) external;
}

interface ICoreAdmin {
    function owner() external view returns (address);
    function setSigner(address newSigner) external;
    function createToken(bytes calldata createArgs, bytes calldata signature) external payable returns (address);
    function buy(address token, uint256 amount, uint256 maxPayAmount, uint256 options, bytes calldata proof)
        external
        payable;
}

/// The SealedOpening module on the live OpenFour of BNB Chain, on a local copy
/// of the chain: registered on the official Registry, bound to a new token by
/// the official Core, and enforced by that Core. On the copy the test acts as
/// the Registry's and the Core's owner, which on the real chain is OpenFour;
/// nothing is sent to the real network. Runs when BSC_RPC_URL is set.
contract SealedForkTest is Test {
    address constant REGISTRY = 0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94;
    bytes32 constant KEY = keccak256("module.trade.shoal_sealed_opening_v3");
    uint256 constant PRESET = 880_000_000_001;
    uint256 constant SIZE = 0.002 ether;

    Shoal shoal;
    ICoreAdmin core;
    address token;
    SealedOpening module;
    bool on;

    address opener = makeAddr("opener");
    address stranger = makeAddr("stranger");

    function setUp() public {
        string memory rpc = vm.envOr("BSC_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        on = true;
        vm.createSelectFork(rpc);
        address live = vm.envOr("FORK_TOKEN", vm.envOr("TOKEN", address(0)));
        core = ICoreAdmin(IOpenFourRegistry(REGISTRY).openFourCore());
        shoal = new Shoal(IOpenFourRegistry(REGISTRY), ISemaphoreVerifier(address(new SemaphoreVerifier())));

        // The preset of a live bonding token, with the trade slot changed.
        // Its supply, sale and raise are taken from that token too, so they are ones the preset's validator accepts.
        (,, uint256 basePreset,,,, uint256 maxSupply, uint256 saleAmount, uint256 raiseAmount,,,,,,,,,,,) =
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
            address(new SealedOpening(address(shoal))),
            3,
            ModuleMeta(KEY, "1.0.0", "SealedOpening", "", address(this), 0),
            true
        );
        registry.upsertPreset(p);
        vm.stopPrank();

        // A creation is signed by the Core's signer; on the copy that is a key of the test.
        (address signer, uint256 signerKey) = makeAddrAndKey("signer");
        vm.prank(core.owner());
        core.setSigner(signer);

        InitParams memory init;
        init.name = "Tide";
        init.symbol = "TIDE";
        init.maxSupply = maxSupply;
        init.saleAmount = saleAmount;
        init.raiseAmount = raiseAmount;
        init.quoteAsset = IOpenFourCore(address(core)).wrappedNative();
        init.tradeParams = abi.encode(SealedOpening.Params(opener, 1 days));
        bytes memory args =
            abi.encode(CreateArgs(block.timestamp, PRESET, block.timestamp + 1 hours, 0, 0, false, address(0), init));
        bytes32 digest = keccak256(abi.encodePacked("createOpenFourToken", block.chainid, opener, keccak256(args)));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(signerKey, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest)));
        vm.prank(opener);
        token = core.createToken(args, abi.encodePacked(r, s, v));
        (,,,,,,,,,,,, address tradeModule,,,,,,,) = IOpenFourCore(address(core)).tokens(token);
        module = SealedOpening(tradeModule);

        vm.deal(opener, 1 ether);
        vm.deal(stranger, 1 ether);
    }

    /// A small round open to all with no rule on wallets: what a stranger, or
    /// the opener on the side, would open to get in first.
    function _round(address who, uint256 tickets) internal returns (uint256 id) {
        id = _open(who, 2, 0, 0, 1, 0);
        _take(who, id, tickets);
    }

    function _open(address who, uint32 minTickets, uint32 maxPerWallet, uint32 minWallets, uint8 parts, uint32 interval)
        internal
        returns (uint256 id)
    {
        vm.prank(who);
        id = shoal.createRound(
            Shoal.Terms(
                token,
                SIZE,
                1,
                minTickets,
                100,
                uint64(block.timestamp + 1 hours),
                uint64(block.timestamp + 2 hours),
                maxPerWallet,
                minWallets,
                address(0),
                0,
                parts,
                interval
            ),
            new address[](0),
            new uint256[](0)
        );
    }

    function _take(address who, uint256 id, uint256 tickets) internal {
        uint256[] memory c = new uint256[](tickets);
        for (uint256 i; i < tickets; ++i) {
            c[i] = uint256(keccak256(abi.encode(who, id, i))) >> 8;
        }
        vm.deal(who, who.balance + tickets * SIZE);
        vm.prank(who);
        shoal.buyTickets{value: tickets * SIZE}(id, c);
    }

    /// A round that meets the module's rules for an opening round: at least
    /// ten wallets, two tickets a wallet against twenty, two parts an hour apart.
    function _openingRound() internal returns (uint256 id) {
        id = _open(opener, 20, 2, 10, 2, 1 hours);
    }

    /// This many different wallets take two tickets each.
    function _crowd(uint256 id, uint256 wallets) internal {
        for (uint256 i; i < wallets; ++i) {
            _take(address(uint160(uint256(keccak256(abi.encode("backer", id, i))))), id, 2);
        }
    }

    function _directBuyFails(address who) internal {
        vm.prank(who);
        (bool ok,) = address(core).call{value: SIZE}(abi.encodeCall(IOpenFourCore.buyByBudget, (token, SIZE, 0, 0, "")));
        assertFalse(ok, "a direct buy by budget went through");
        vm.prank(who);
        (ok,) = address(core).call{value: SIZE}(abi.encodeCall(ICoreAdmin.buy, (token, 1000 ether, SIZE, 0, "")));
        assertFalse(ok, "a direct buy went through");
    }

    function test_fork_the_official_core_binds_the_module_to_the_token() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        assertEq(block.chainid, 56);
        (, string memory tag,) = module.descriptor();
        assertEq(tag, "module.trade.shoal_sealed_opening_v3");
        assertEq(module.boundToken(), token);
        assertEq(module.fourCore(), address(core));
        assertEq(module.shoal(), address(shoal));
        assertEq(module.opener(), opener);
        assertEq(module.sealedUntil(), block.timestamp + 1 days);
        assertEq(module.openingRound(), 0);
        assertFalse(module.opened());
    }

    function test_fork_nobody_buys_before_the_opening_round() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        _directBuyFails(stranger);
        _directBuyFails(opener);

        // A round on Shoal by someone else cannot open the launch either, and
        // nor can a second round of the opener's own: one round is named, and
        // only that one makes the first buy.
        uint256 theirs = _round(stranger, 3);
        uint256 ours = _openingRound();
        _crowd(ours, 10);
        uint256 second = _round(opener, 2);
        vm.prank(stranger);
        vm.expectRevert(SealedOpening.NotTheOpener.selector);
        module.nameOpeningRound(theirs);
        vm.prank(opener);
        vm.expectRevert(SealedOpening.NotTheOpenersRoundForThisToken.selector);
        module.nameOpeningRound(theirs);
        vm.prank(opener);
        module.nameOpeningRound(ours);
        assertEq(module.openingRound(), ours);
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(SealedOpening.OpeningRoundAlreadyNamed.selector, ours));
        module.nameOpeningRound(second);

        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert();
        shoal.execute(theirs);
        vm.expectRevert();
        shoal.execute(second);
        assertFalse(module.opened());
        _directBuyFails(stranger);

        // The named round makes the first buy, at one price for every ticket.
        shoal.execute(ours);
        assertTrue(module.opened());
        Shoal.Round memory r = shoal.roundOf(ours);
        assertTrue(r.bought);
        assertGt(r.tokensPerTicket, 0);
        assertEq(shoal.buying(), 0);
        emit log_named_uint("tokens per ticket in the opening round", r.tokensPerTicket);

        // After it the token trades like any other, the stranger's round included.
        vm.prank(stranger);
        IOpenFourCore(address(core)).buyByBudget{value: SIZE}(token, SIZE, 0, 0, "");
        shoal.execute(theirs);
        assertTrue(shoal.roundOf(theirs).bought);
        assertLt(shoal.roundOf(theirs).tokensPerTicket, r.tokensPerTicket);
    }

    function test_fork_a_round_the_opener_did_not_name_cannot_buy_first() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        // The opener opens a round and names none: nothing buys, not even that round.
        uint256 unnamed = _round(opener, 3);
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert();
        shoal.execute(unnamed);
        assertEq(module.openingRound(), 0);
        // It is too late to name it: its sale has closed.
        vm.prank(opener);
        vm.expectRevert(SealedOpening.RoundIsNotSelling.selector);
        module.nameOpeningRound(unnamed);
        _directBuyFails(stranger);
    }

    function test_fork_after_a_failed_opening_round_the_token_opens_only_by_time() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        // The named round is taken by nine wallets where it needs ten, so it fails.
        uint256 ours = _openingRound();
        _crowd(ours, 9);
        vm.prank(opener);
        module.nameOpeningRound(ours);
        uint256 second = _round(opener, 3);
        vm.warp(block.timestamp + 1 hours);
        assertEq(uint8(shoal.stateOf(ours)), uint8(Shoal.State.Failed));
        // No other round takes its place.
        vm.prank(opener);
        vm.expectRevert(abi.encodeWithSelector(SealedOpening.OpeningRoundAlreadyNamed.selector, ours));
        module.nameOpeningRound(second);
        vm.expectRevert();
        shoal.execute(second);
        _directBuyFails(stranger);
        _directBuyFails(opener);
        assertFalse(module.opened());
        // When the sealed time runs out, the token opens to everyone.
        vm.warp(module.sealedUntil());
        vm.prank(stranger);
        IOpenFourCore(address(core)).buyByBudget{value: SIZE}(token, SIZE, 0, 0, "");
    }

    function test_fork_only_a_round_that_meets_the_rules_can_be_named() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        // Read from the real Shoal: the terms it enforces on the round.
        uint256 fewWallets = _open(opener, 20, 2, 9, 2, 1 hours);
        vm.prank(opener);
        vm.expectRevert(
            abi.encodeWithSelector(SealedOpening.OpeningRoundNeedsMoreWallets.selector, uint32(9), uint32(10))
        );
        module.nameOpeningRound(fewWallets);

        uint256 noCap = _open(opener, 20, 0, 0, 2, 1 hours);
        vm.prank(opener);
        vm.expectRevert(
            abi.encodeWithSelector(SealedOpening.OpeningRoundNeedsMoreWallets.selector, uint32(0), uint32(10))
        );
        module.nameOpeningRound(noCap);

        uint256 bigShare = _open(opener, 20, 3, 10, 2, 1 hours);
        vm.prank(opener);
        vm.expectRevert(
            abi.encodeWithSelector(SealedOpening.OpeningRoundWalletShareTooLarge.selector, uint32(3), uint32(20))
        );
        module.nameOpeningRound(bigShare);

        uint256 atOnce = _open(opener, 20, 2, 10, 1, 0);
        vm.prank(opener);
        vm.expectRevert(
            abi.encodeWithSelector(SealedOpening.OpeningRoundReleasesTooFast.selector, uint8(1), uint256(0))
        );
        module.nameOpeningRound(atOnce);

        uint256 tooSoon = _open(opener, 20, 2, 10, 2, 1 hours - 1);
        vm.prank(opener);
        vm.expectRevert(
            abi.encodeWithSelector(SealedOpening.OpeningRoundReleasesTooFast.selector, uint8(2), uint256(1 hours - 1))
        );
        module.nameOpeningRound(tooSoon);
        assertEq(module.openingRound(), 0);
        assertFalse(module.meetsOpeningRules(tooSoon));

        // A round that meets them is named, and Shoal holds it to its terms:
        // an eleventh ticket for one wallet is refused, and nine wallets cannot make it buy.
        uint256 ours = _openingRound();
        assertTrue(module.meetsOpeningRules(ours));
        vm.prank(opener);
        module.nameOpeningRound(ours);
        _crowd(ours, 9);
        address greedy = makeAddr("greedy");
        vm.deal(greedy, 1 ether);
        uint256[] memory three = new uint256[](3);
        for (uint256 i; i < 3; ++i) {
            three[i] = uint256(keccak256(abi.encode("greedy", i))) >> 8;
        }
        vm.prank(greedy);
        vm.expectRevert();
        shoal.buyTickets{value: 3 * SIZE}(ours, three);
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert();
        shoal.execute(ours);
        assertFalse(module.opened());
    }

    function test_fork_the_launch_opens_by_itself_if_the_round_never_buys() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        _directBuyFails(stranger);
        vm.warp(module.sealedUntil());
        vm.prank(stranger);
        IOpenFourCore(address(core)).buyByBudget{value: SIZE}(token, SIZE, 0, 0, "");
    }
}

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
    function allowance(address, address) external view returns (uint256);
}

/// A round for a token that is priced in a stablecoin, not in BNB, as Stock
/// Meme tokens are priced in another asset: on a local copy of BNB Chain the
/// official Core launches such a token, and a round pays for its tickets, buys
/// and pays out in that asset. Runs when BSC_RPC_URL is set.
contract QuotedForkTest is Test {
    address constant REGISTRY = 0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94;
    /// Tether USD on BNB Chain.
    address constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    uint256 constant SIZE = 5 ether; // five dollars a ticket

    Shoal shoal;
    ICoreAdmin core;
    address token;
    bool on;

    address opener = makeAddr("opener");
    address payer = makeAddr("payer");
    address fresh = makeAddr("fresh");

    function setUp() public {
        string memory rpc = vm.envOr("BSC_RPC_URL", string(""));
        if (bytes(rpc).length == 0) return;
        on = true;
        vm.createSelectFork(rpc);
        address live = vm.envOr("FORK_TOKEN", vm.envOr("TOKEN", address(0)));
        core = ICoreAdmin(IOpenFourRegistry(REGISTRY).openFourCore());
        shoal = new Shoal(IOpenFourRegistry(REGISTRY), ISemaphoreVerifier(address(new SemaphoreVerifier())));

        (,, uint256 preset,,,, uint256 maxSupply, uint256 saleAmount, uint256 raiseAmount,,,,,,,,,,,) =
            IOpenFourCore(address(core)).tokens(live);
        (address signer, uint256 signerKey) = makeAddrAndKey("signer");
        vm.prank(core.owner());
        core.setSigner(signer);

        InitParams memory init;
        init.name = "Dollar Meme";
        init.symbol = "DMEME";
        init.maxSupply = maxSupply;
        init.saleAmount = saleAmount;
        init.raiseAmount = raiseAmount * 600;
        init.quoteAsset = USDT;
        bytes memory args =
            abi.encode(CreateArgs(block.timestamp, preset, block.timestamp + 1 hours, 0, 0, false, address(0), init));
        bytes32 digest = keccak256(abi.encodePacked("createOpenFourToken", block.chainid, opener, keccak256(args)));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(signerKey, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest)));
        vm.prank(opener);
        token = core.createToken(args, abi.encodePacked(r, s, v));

        deal(USDT, payer, 1_000 ether);
        vm.prank(payer);
        IERC20Min(USDT).approve(address(shoal), type(uint256).max);
    }

    function _tickets(uint256 id, uint256 n) internal {
        uint256[] memory c = new uint256[](n);
        for (uint256 i; i < n; ++i) {
            c[i] = uint256(keccak256(abi.encode(id, i))) >> 8;
        }
        vm.prank(payer);
        shoal.buyTickets(id, c);
    }

    function test_fork_a_round_for_a_token_priced_in_a_stablecoin() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        (,,,,,,,,, address quote,,,,,,,,,,) = IOpenFourCore(address(core)).tokens(token);
        assertEq(quote, USDT);

        uint256 n = 4;
        uint256 id = shoal.createRound(
            Shoal.Terms(
                token,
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
            ),
            new address[](0),
            new uint256[](0)
        );
        assertEq(shoal.roundOf(id).quote, USDT);
        _tickets(id, n);
        assertEq(IERC20Min(USDT).balanceOf(address(shoal)), n * SIZE);

        vm.warp(block.timestamp + 1 hours);
        shoal.execute(id);
        Shoal.Round memory r = shoal.roundOf(id);
        assertTrue(r.bought);
        assertGt(r.tokensPerTicket, 0);
        // The Core's allowance is withdrawn, and what the buy left is what the round still holds.
        assertEq(IERC20Min(USDT).allowance(address(shoal), address(core)), 0);
        assertGe(IERC20Min(USDT).balanceOf(address(shoal)), n * r.backPerTicket);
        assertGe(IERC20Min(token).balanceOf(address(shoal)), n * r.tokensPerTicket);
        assertEq(address(shoal).balance, 0);
        emit log_named_uint("tokens per ticket", r.tokensPerTicket);
        emit log_named_uint("stablecoin back per ticket", r.backPerTicket);
    }

    function test_fork_a_failed_stablecoin_round_holds_every_ticket_in_full() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        // A price limit nothing can meet.
        uint256 id = shoal.createRound(
            Shoal.Terms(
                token,
                SIZE,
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
        _tickets(id, 3);
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert();
        shoal.execute(id);
        vm.warp(block.timestamp + 2 hours);
        assertEq(uint8(shoal.stateOf(id)), uint8(Shoal.State.Failed));
        assertEq(IERC20Min(USDT).balanceOf(address(shoal)), 3 * SIZE);
        assertEq(IERC20Min(USDT).allowance(address(shoal), address(core)), 0);
    }
}
