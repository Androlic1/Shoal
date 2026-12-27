// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {Shoal} from "../src/Shoal.sol";
import {Rosters} from "../src/Rosters.sol";
import {SealedOpening} from "../src/SealedOpening.sol";
import {IOpenFourRegistry, IOpenFourCore} from "../src/interfaces/IOpenFour.sol";
import {OpenFourTypes} from "../src/interfaces/IOpenFourModule.sol";
import {ProofMaker} from "./Proofs.t.sol";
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
    function sell(address token, uint256 amount, uint256 minReceiveAmount, uint256 options, bytes calldata proof)
        external;
    function migrate(address token) external;
}

interface IVaultBooks {
    /// 0 Created, 1 Trading, 2 MigratePending, 3 Migrated, 4 Terminal, 5 SoldOut.
    function phase() external view returns (uint8);
    function totalRaised() external view returns (uint256);
    function remainingForSale() external view returns (uint256);
}

interface ITokenLike {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// A trade module that lets every trade through and caps each buy at a number
/// of tokens. It stands for any module that answers with `maxAmount`, to show
/// what the official Core does with that answer.
contract CappedTrades {
    address public token;
    uint256 public cap;
    bytes private _params;
    string private _version;

    function init(address token_, address, bytes calldata params, string calldata version) external {
        require(token == address(0), "initialized");
        token = token_;
        cap = abi.decode(params, (uint256));
        _params = params;
        _version = version;
    }

    function descriptor() external view returns (bytes8, string memory, string memory) {
        return (bytes8(keccak256("module.trade.test_capped")), "module.trade.test_capped", _version);
    }

    function evaluate(OpenFourTypes.TradeContext calldata ctx)
        external
        view
        returns (OpenFourTypes.TradeResult memory)
    {
        return OpenFourTypes.TradeResult(
            true, 0, ctx.isBuy ? cap : type(uint256).max, new OpenFourTypes.FeeTier[](0), ""
        );
    }

    function getInitParams() external view returns (bytes memory) {
        return _params;
    }
}

/// The SealedOpening module on the live OpenFour of BNB Chain, on a local copy
/// of the chain: registered on the official Registry, bound to a new token by
/// the official Core, and enforced by that Core. On the copy the test acts as
/// the Registry's and the Core's owner, which on the real chain is OpenFour;
/// nothing is sent to the real network. Runs when BSC_RPC_URL is set.
contract SealedForkTest is ProofMaker {
    address constant REGISTRY = 0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94;
    bytes32 constant KEY = keccak256("module.trade.shoal_sealed_opening_v6");
    uint256 constant PRESET = 880_000_000_001;
    uint256 constant SIZE = 0.002 ether;

    /// What the Core answers with when a buy by budget finds no amount the trade module lets through.
    bytes4 constant CORE_BUDGET_NOT_EXECUTABLE = bytes4(keccak256("CoreErrBudgetNotExecutable()"));
    bytes4 constant CORE_TRADE_MAX = bytes4(keccak256("CoreErrTradeMax()"));

    Shoal shoal;
    ICoreAdmin core;
    address token;
    SealedOpening module;
    bool on;
    uint256 basePreset;
    uint256 signerKey;
    uint256 requestId;
    InitParams init;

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
        uint256 maxSupply;
        uint256 saleAmount;
        uint256 raiseAmount;
        (,, basePreset,,,, maxSupply, saleAmount, raiseAmount,,,,,,,,,,,) = IOpenFourCore(address(core)).tokens(live);
        _register(
            PRESET, KEY, address(new SealedOpening(address(shoal), address(new Rosters()))), "Shoal sealed opening"
        );

        // A creation is signed by the Core's signer; on the copy that is a key of the test.
        address signer;
        (signer, signerKey) = makeAddrAndKey("signer");
        vm.prank(core.owner());
        core.setSigner(signer);

        init.name = "Tide";
        init.symbol = "TIDE";
        init.maxSupply = maxSupply;
        init.saleAmount = saleAmount;
        init.raiseAmount = raiseAmount;
        init.quoteAsset = IOpenFourCore(address(core)).wrappedNative();
        init.tradeParams = abi.encode(SealedOpening.Params(opener, 1 days, 0));
        vm.deal(opener, 1 ether);
        vm.deal(stranger, 1 ether);

        (bool ok, bytes memory out) = _create(PRESET, 0);
        require(ok, "the token was not created");
        token = abi.decode(out, (address));
        (,,,,,,,,,,,, address tradeModule,,,,,,,) = IOpenFourCore(address(core)).tokens(token);
        module = SealedOpening(tradeModule);
    }

    /// The preset of the live token with the trade slot changed to `impl`, registered as the Registry's owner.
    function _register(uint256 presetId, bytes32 key, address impl, string memory name) internal {
        IRegistryAdmin registry = IRegistryAdmin(REGISTRY);
        Preset memory p = registry.getPreset(basePreset);
        p.id = presetId;
        p.name = name;
        p.tradeModuleId = key;
        p.active = true;
        p.createEnabled = true;
        vm.startPrank(registry.owner());
        registry.upsertModule(key, impl, 3, ModuleMeta(key, "1.0.0", name, "", address(this), 0), true);
        registry.upsertPreset(p);
        vm.stopPrank();
    }

    /// The opener creates a token of a preset, with `presale` spent on the
    /// creator's own first buy inside the creation. Returns what the Core answered.
    function _create(uint256 presetId, uint256 presale) internal returns (bool ok, bytes memory out) {
        bytes memory args = abi.encode(
            CreateArgs(++requestId, presetId, block.timestamp + 1 hours, 0, presale, false, address(0), init)
        );
        bytes32 digest = keccak256(abi.encodePacked("createOpenFourToken", block.chainid, opener, keccak256(args)));
        (uint8 v, bytes32 r, bytes32 s) =
            vm.sign(signerKey, keccak256(abi.encodePacked("\x19Ethereum Signed Message:\n32", digest)));
        vm.prank(opener);
        (ok, out) = address(core).call{value: presale}(
            abi.encodeCall(ICoreAdmin.createToken, (args, abi.encodePacked(r, s, v)))
        );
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
        return _openUntil(
            who,
            minTickets,
            maxPerWallet,
            minWallets,
            parts,
            interval,
            uint64(block.timestamp + 1 hours),
            uint64(block.timestamp + 2 hours)
        );
    }

    function _openUntil(
        address who,
        uint32 minTickets,
        uint32 maxPerWallet,
        uint32 minWallets,
        uint8 parts,
        uint32 interval,
        uint64 commitEnd,
        uint64 executeEnd
    ) internal returns (uint256 id) {
        vm.prank(who);
        id = shoal.createRound(
            Shoal.Terms(
                token,
                SIZE,
                1,
                minTickets,
                100,
                commitEnd,
                executeEnd,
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
        assertEq(tag, "module.trade.shoal_sealed_opening_v6");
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

    function test_fork_a_round_that_can_buy_after_the_seal_ends_cannot_be_named() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        uint64 sealedUntil = module.sealedUntil();
        // A round that meets every other rule, whose buy may still be made a second after the token has opened.
        uint256 late = _openUntil(opener, 20, 2, 10, 2, 1 hours, sealedUntil - 1 hours, sealedUntil + 1);
        vm.prank(opener);
        vm.expectRevert(
            abi.encodeWithSelector(SealedOpening.OpeningRoundCanBuyAfterTheSeal.selector, sealedUntil + 1, sealedUntil)
        );
        module.nameOpeningRound(late);
        assertFalse(module.meetsOpeningRules(late));
        assertEq(module.openingRound(), 0);

        // With the buy closing in the second the seal ends, it is named, and
        // in the last second it can buy the Core still refuses everyone else.
        uint256 inTime = _openUntil(opener, 20, 2, 10, 2, 1 hours, sealedUntil - 1 hours, sealedUntil);
        assertTrue(module.meetsOpeningRules(inTime));
        vm.prank(opener);
        module.nameOpeningRound(inTime);
        _crowd(inTime, 10);
        vm.warp(sealedUntil - 1);
        _directBuyFails(stranger);
        _directBuyFails(opener);
        shoal.execute(inTime);
        assertTrue(module.opened());
    }

    /// What comes back from the official Core when the module refuses a
    /// trade. A front end reads the reason from this, so it is asserted byte
    /// for byte.
    function test_fork_what_the_core_answers_when_the_module_refuses() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        bytes memory reason =
            abi.encodeWithSelector(SealedOpening.SealedUntilTheOpeningRound.selector, module.sealedUntil());

        // A buy of a number of tokens: the module's own reason, unchanged.
        vm.prank(stranger);
        (bool ok, bytes memory out) =
            address(core).call{value: SIZE}(abi.encodeCall(ICoreAdmin.buy, (token, 1000 ether, SIZE, 0, "")));
        assertFalse(ok);
        assertEq(out, reason, "buy");

        // A buy by budget: the Core looks for an amount the module lets
        // through, finds none, and answers with an error of its own that does
        // not carry the module's reason.
        vm.prank(stranger);
        (ok, out) = address(core).call{value: SIZE}(abi.encodeCall(IOpenFourCore.buyByBudget, (token, SIZE, 0, 0, "")));
        assertFalse(ok);
        assertEq(out, abi.encodeWithSelector(CORE_BUDGET_NOT_EXECUTABLE), "buy by budget");

        // A sell: the module's own reason.
        vm.prank(stranger);
        (ok, out) = address(core).call(abi.encodeCall(ICoreAdmin.sell, (token, 1000 ether, 0, 0, "")));
        assertFalse(ok);
        assertEq(out, reason, "sell");

        // A round that is not the opening round buys by budget through Shoal,
        // so its buy fails with the Core's error.
        uint256 theirs = _round(stranger, 3);
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(CORE_BUDGET_NOT_EXECUTABLE);
        shoal.execute(theirs);
    }

    /// OpenFour lets a creator buy inside the creation itself. The Core asks
    /// the module about that buy like any other, and the creation fails.
    function test_fork_a_creator_cannot_buy_inside_the_creation() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        vm.deal(opener, 1 ether);
        (bool ok, bytes memory out) = _create(PRESET, 0.01 ether);
        assertFalse(ok, "a sealed token was created with a buy by its creator");
        assertEq(bytes4(out), SealedOpening.SealedUntilTheOpeningRound.selector);
        // The same creation without the buy goes through.
        (ok,) = _create(PRESET, 0);
        assertTrue(ok);
    }

    /// The Core holds each trade to the `maxAmount` a trade module answers
    /// with. That bounds one trade and not one buyer: the same buyer trades
    /// again. A module that only judges trades, as SealedOpening does, keeps
    /// no count, so it cannot hold the buyer directly behind the opening buy
    /// to a size.
    function test_fork_the_core_caps_a_trade_at_the_modules_answer_and_not_a_buyer() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        uint256 cap = init.saleAmount / 1000;
        _register(PRESET + 1, keccak256("module.trade.test_capped"), address(new CappedTrades()), "Capped");
        init.tradeParams = abi.encode(cap);
        (bool ok, bytes memory out) = _create(PRESET + 1, 0);
        assertTrue(ok);
        address capped = abi.decode(out, (address));
        vm.deal(stranger, 10 ether);

        // Over the cap in one trade: refused.
        vm.prank(stranger);
        (ok, out) =
            address(core).call{value: 1 ether}(abi.encodeCall(ICoreAdmin.buy, (capped, cap + 1, 1 ether, 0, "")));
        assertFalse(ok);
        assertEq(out, abi.encodeWithSelector(CORE_TRADE_MAX));
        // A budget that would buy more is cut down to the cap.
        vm.prank(stranger);
        IOpenFourCore(address(core)).buyByBudget{value: 1 ether}(capped, 1 ether, 0, 0, "");
        uint256 first = ITokenLike(capped).balanceOf(stranger);
        assertLe(first, cap);
        assertGt(first, cap - cap / 100);
        // The same buyer, a moment later: another trade up to the cap.
        vm.prank(stranger);
        core.buy{value: 1 ether}(capped, cap, 1 ether, 0, "");
        assertEq(ITokenLike(capped).balanceOf(stranger), first + cap);
    }

    function _vault() internal view returns (IVaultBooks) {
        (,,,,,,,,,, address vault,,,,,,,,,) = IOpenFourCore(address(core)).tokens(token);
        return IVaultBooks(vault);
    }

    /// A sealed token from creation to graduation on the official Core: the
    /// opening buy by the named round, a public buy, a sell, the buy that
    /// sells the curve out, migration, and a share of the opening round paid
    /// to a new address afterwards. With LIFECYCLE_OUT set, what happened is
    /// written there as JSON.
    function test_fork_a_sealed_token_through_its_whole_life() public {
        if (!on) {
            vm.skip(true);
            return;
        }
        IVaultBooks vault = _vault();
        string memory j = "lifecycle";
        vm.serializeUint(j, "chainId", block.chainid);
        vm.serializeUint(j, "forkedAtBlock", block.number);
        vm.serializeAddress(j, "registry", REGISTRY);
        vm.serializeAddress(j, "core", address(core));
        vm.serializeUint(j, "basePresetId", basePreset);
        (, string memory tag,) = module.descriptor();
        vm.serializeString(j, "tradeModuleTag", tag);
        vm.serializeString(j, "saleAmount", vm.toString(init.saleAmount));
        vm.serializeString(j, "raiseAmount", vm.toString(init.raiseAmount));
        assertEq(vault.phase(), 1);
        assertEq(vault.totalRaised(), 0);
        assertEq(vault.remainingForSale(), init.saleAmount);

        // The opening round: ten wallets with two tickets each. The first
        // wallet's tickets carry real keys, so that one can be claimed below.
        uint256 ours = _openingRound();
        uint256[] memory commitments = new uint256[](20);
        uint256[] memory real = _commitments(_seeds(2));
        for (uint256 w; w < 10; ++w) {
            address who = address(uint160(uint256(keccak256(abi.encode("backer", w)))));
            uint256[] memory c = new uint256[](2);
            for (uint256 i; i < 2; ++i) {
                c[i] = w == 0 ? real[i] : uint256(keccak256(abi.encode(who, i))) >> 8;
                commitments[2 * w + i] = c[i];
            }
            vm.deal(who, 2 * SIZE);
            vm.prank(who);
            shoal.buyTickets{value: 2 * SIZE}(ours, c);
        }
        vm.prank(opener);
        module.nameOpeningRound(ours);
        vm.warp(block.timestamp + 1 hours);
        _directBuyFails(stranger);

        // 1. The opening buy.
        shoal.execute(ours);
        Shoal.Round memory r = shoal.roundOf(ours);
        assertTrue(module.opened());
        uint256 raised = vault.totalRaised();
        uint256 left = vault.remainingForSale();
        assertGt(raised, 0);
        assertEq(init.saleAmount - left, ITokenLike(token).balanceOf(address(shoal)));
        assertGe(ITokenLike(token).balanceOf(address(shoal)), uint256(r.tokensPerTicket) * 20);
        {
            string memory o = "openingBuy";
            vm.serializeUint(o, "round", ours);
            vm.serializeUint(o, "wallets", r.wallets);
            vm.serializeUint(o, "tickets", r.tickets);
            vm.serializeString(o, "paid", vm.toString(20 * SIZE - 20 * r.backPerTicket));
            vm.serializeString(o, "tokensPerTicket", vm.toString(r.tokensPerTicket));
            vm.serializeString(o, "totalRaisedAfter", vm.toString(raised));
            vm.serializeString(j, "openingBuy", vm.serializeString(o, "remainingForSaleAfter", vm.toString(left)));
        }

        // 2. A public buy.
        uint256 coin = stranger.balance;
        vm.prank(stranger);
        IOpenFourCore(address(core)).buyByBudget{value: 0.05 ether}(token, 0.05 ether, 0, 0, "");
        uint256 got = ITokenLike(token).balanceOf(stranger);
        assertGt(got, 0);
        assertEq(vault.remainingForSale(), left - got);
        assertGt(vault.totalRaised(), raised);
        // A later buyer pays more for a token than the opening round did.
        assertGt((coin - stranger.balance) * 1e18 / got, (SIZE - r.backPerTicket) * 1e18 / r.tokensPerTicket);
        {
            string memory o = "publicBuy";
            vm.serializeString(o, "paid", vm.toString(coin - stranger.balance));
            vm.serializeString(o, "tokens", vm.toString(got));
            vm.serializeString(o, "totalRaisedAfter", vm.toString(vault.totalRaised()));
            vm.serializeString(j, "publicBuy", vm.serializeString(o, "remainingForSaleAfter", vm.toString(left - got)));
        }

        // 3. A sell of half of it.
        raised = vault.totalRaised();
        coin = stranger.balance;
        vm.startPrank(stranger);
        ITokenLike(token).approve(address(core), got / 2);
        core.sell(token, got / 2, 0, 0, "");
        vm.stopPrank();
        assertEq(ITokenLike(token).balanceOf(stranger), got - got / 2);
        assertGt(stranger.balance, coin);
        assertEq(vault.remainingForSale(), left - got + got / 2);
        assertLt(vault.totalRaised(), raised);
        {
            string memory o = "sell";
            vm.serializeString(o, "tokens", vm.toString(got / 2));
            vm.serializeString(o, "received", vm.toString(stranger.balance - coin));
            vm.serializeString(o, "totalRaisedAfter", vm.toString(vault.totalRaised()));
            vm.serializeString(
                j, "sell", vm.serializeString(o, "remainingForSaleAfter", vm.toString(vault.remainingForSale()))
            );
        }

        // 4. Graduation: one buyer takes everything the curve still sells.
        address whale = makeAddr("whale");
        vm.deal(whale, init.raiseAmount * 2);
        coin = whale.balance;
        vm.recordLogs();
        vm.prank(whale);
        IOpenFourCore(address(core)).buyByBudget{value: coin}(token, coin, 0, 0, "");
        bool byTheBuy = vault.phase() == 3;
        if (!byTheBuy) core.migrate(token);
        assertEq(vault.phase(), 3, "the vault is not migrated");
        assertEq(vault.remainingForSale(), 0);
        bool announced;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 migrated = keccak256(
            "MigrateExecuted(uint256,address,address,address,address,bytes8,uint256,uint256,bytes32,uint8,bytes)"
        );
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(core) && logs[i].topics[0] == migrated) {
                assertEq(address(uint160(uint256(logs[i].topics[3]))), token);
                announced = true;
            }
        }
        assertTrue(announced, "MigrateExecuted was not emitted");
        {
            string memory o = "migration";
            vm.serializeString(o, "soldOutBuyPaid", vm.toString(coin - whale.balance));
            vm.serializeBool(o, "migratedByTheBuyThatSoldOut", byTheBuy);
            vm.serializeUint(o, "vaultPhaseAfter", vault.phase());
            vm.serializeBool(o, "migrateExecutedEmitted", announced);
            vm.serializeString(j, "migration", vm.serializeString(o, "totalRaised", vm.toString(vault.totalRaised())));
        }

        // After migration the curve takes no more trades.
        _directBuyFails(stranger);

        // The opening round still pays: the first part of one ticket goes to
        // a new address, with a real proof, after the token has left the curve.
        address fresh = makeAddr("fresh");
        (uint256 part,) = shoal.partShare(ours, 0);
        Shoal.Proof memory p =
            _prove("ticket-0", shoal.messageFor(1, fresh, address(0), 0, 0), shoal.spendScope(ours, 0), commitments);
        shoal.claim(ours, 0, p, fresh, address(0), 0, 0);
        assertEq(ITokenLike(token).balanceOf(fresh), part);
        assertGt(part, 0);
        vm.serializeString(j, "claimAfterMigration", vm.toString(part));

        string memory doc = vm.serializeString(
            j,
            "note",
            "Run on a local copy of BNB Chain against the official OpenFour Registry and Core. The module and the preset were registered on the copy as the Registry's owner; nothing was sent to the real network, and the token and round exist on the copy only."
        );
        string memory outPath = vm.envOr("LIFECYCLE_OUT", string(""));
        if (bytes(outPath).length != 0) vm.writeJson(doc, outPath);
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
