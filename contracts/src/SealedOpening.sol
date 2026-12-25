// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {
    IOpenFourTradeModule,
    IOpenFourModuleSchema,
    OpenFourTypes,
    ParamDescriptor,
    ModuleEncodeSchema
} from "./interfaces/IOpenFourModule.sol";

interface IShoalRounds {
    function buying() external view returns (uint256);
    function openerOf(uint256 id) external view returns (address token, address creator);
    /// 0 none, 1 open, 2 ready, 3 bought, 4 failed.
    function stateOf(uint256 id) external view returns (uint8);
}

/// @title SealedOpening
/// @notice An OpenFour trade module for a launch whose first buy is a Shoal round.
///
/// A token created with this module cannot be bought by anyone until one
/// round on Shoal, the opening round, has made its one buy, at one price for
/// every ticket. After that buy the token trades like any other. If the round
/// never buys, the token opens by itself when the sealed time runs out, so a
/// launch cannot stay shut.
///
/// The opening round is one round and no other. The opener names it here
/// once, while its tickets are still sold, and it can never be changed:
/// `openingRound` says which it is, to anyone, before they pay. Until a round
/// is named nothing buys. Before the opening round buys, the Core refuses
/// every other buyer: a wallet, a round on Shoal opened by someone else, and
/// any other round of the opener's own. There is no key that can lift or
/// extend the seal, and none that can move it to another round.
contract SealedOpening is IOpenFourTradeModule, IOpenFourModuleSchema {
    /// The longest a launch may stay sealed.
    uint64 public constant MAX_SEALED_TIME = 14 days;

    /// Returned to the Core as the reason for a refusal.
    error SealedUntilTheOpeningRound(uint64 sealedUntil);
    error NotTheOpener();
    error OpeningRoundAlreadyNamed(uint256 id);
    error NotTheOpenersRoundForThisToken();
    error RoundIsNotSelling();

    /// The opener named the one round whose buy opens the launch.
    event OpeningRoundNamed(uint256 indexed id);

    uint8 private constant ROUND_OPEN = 1;
    uint8 private constant ROUND_BOUGHT = 3;

    struct Params {
        address opener; // who may open the round on Shoal
        uint64 sealedFor; // seconds from creation after which the token opens anyway
    }

    address public boundToken;
    address public fourCore;
    address public opener;
    uint64 public sealedUntil;
    /// The one round on Shoal that may make the first buy. Zero until the
    /// opener names it; fixed from then on.
    uint256 public openingRound;

    bool private _initialized;
    bytes private _initParams;
    string private _moduleVersion;

    /// The Shoal contract whose rounds open launches. It is fixed in the
    /// module's code and is the same for every copy, so a creator cannot
    /// point a launch at a look-alike that lets a chosen wallet in first: a
    /// token that carries this module is sealed by this Shoal and no other.
    address public immutable shoal;

    /// The implementation itself is never a module; only its copies are.
    constructor(address shoal_) {
        require(shoal_.code.length != 0, "SealedOpening: shoal is not a contract");
        shoal = shoal_;
        _initialized = true;
    }

    function init(address token, address fourCore_, bytes calldata params, string calldata moduleVersion_)
        external
        override
    {
        require(!_initialized, "SealedOpening: initialized");
        _initialized = true;
        require(token != address(0) && fourCore_ != address(0), "SealedOpening: zero address");
        Params memory p = abi.decode(params, (Params));
        require(p.opener != address(0), "SealedOpening: zero opener");
        require(p.sealedFor != 0 && p.sealedFor <= MAX_SEALED_TIME, "SealedOpening: bad sealed time");

        boundToken = token;
        fourCore = fourCore_;
        opener = p.opener;
        sealedUntil = uint64(block.timestamp) + p.sealedFor;
        _initParams = params;
        _moduleVersion = moduleVersion_;
    }

    function descriptor() external view override returns (bytes8 tagId, string memory tag, string memory version) {
        tag = "module.trade.shoal_sealed_opening_v2";
        return (bytes8(keccak256(bytes(tag))), tag, _moduleVersion);
    }

    /// Names the opening round. Only the opener may, only once, and only a
    /// round that the opener created on Shoal for this token and whose
    /// tickets are still being sold: a round that has closed, bought or
    /// failed cannot be named. If the named round later fails, no other round
    /// takes its place, and the token opens when the sealed time runs out.
    function nameOpeningRound(uint256 id) external {
        if (msg.sender != opener) revert NotTheOpener();
        if (openingRound != 0) revert OpeningRoundAlreadyNamed(openingRound);
        (address token, address creator) = IShoalRounds(shoal).openerOf(id);
        if (id == 0 || token != boundToken || creator != opener) revert NotTheOpenersRoundForThisToken();
        if (IShoalRounds(shoal).stateOf(id) != ROUND_OPEN) revert RoundIsNotSelling();
        openingRound = id;
        emit OpeningRoundNamed(id);
    }

    /// Whether the opening round has made its buy. From then on the launch is
    /// open for good.
    function opened() public view returns (bool) {
        uint256 id = openingRound;
        return id != 0 && IShoalRounds(shoal).stateOf(id) == ROUND_BOUGHT;
    }

    /// Whether nothing is raised and the sealed time has not run out. The
    /// launch is sealed if this holds and the opening round has not bought.
    function isSealed(uint256 totalRaised, uint256 timestamp) public view returns (bool) {
        // Only the opening round can buy while the launch is sealed, so
        // anything raised means that round has bought.
        return totalRaised == 0 && timestamp < sealedUntil;
    }

    function evaluate(OpenFourTypes.TradeContext calldata ctx)
        external
        view
        override
        returns (OpenFourTypes.TradeResult memory)
    {
        require(fourCore != address(0), "SealedOpening: not initialized");
        require(ctx.token == boundToken, "SealedOpening: wrong token");

        // While the launch is sealed the only trade let through is the
        // opening round's buy. Sells are refused too: nothing has been sold
        // yet, so a sell could only come from tokens that reached a wallet
        // some other way, ahead of the round.
        if (
            isSealed(ctx.totalRaised, ctx.timestamp) && !(ctx.isBuy && _isOpeningRound(ctx.trader))
                // Once the opening round has bought, the launch is open for good,
                // even if every buyer sells back and nothing is left raised.
                && !opened()
        ) {
            return OpenFourTypes.TradeResult({
                allowed: false,
                minAmount: 0,
                maxAmount: 0,
                fees: new OpenFourTypes.FeeTier[](0),
                revertData: abi.encodeWithSelector(SealedUntilTheOpeningRound.selector, sealedUntil)
            });
        }
        return OpenFourTypes.TradeResult({
            allowed: true,
            minAmount: 0,
            maxAmount: type(uint256).max,
            fees: new OpenFourTypes.FeeTier[](0),
            revertData: ""
        });
    }

    /// The buyer is Shoal, in the middle of the buy of the opening round. If
    /// Shoal cannot be read, this call fails and the trade with it: an
    /// unreadable answer never opens the launch. The seal still ends by time,
    /// because this is not asked once it has.
    function _isOpeningRound(address trader) private view returns (bool) {
        uint256 id = openingRound;
        if (trader != shoal || id == 0) return false;
        return IShoalRounds(shoal).buying() == id;
    }

    function moduleEncodeSchema() external pure override returns (ModuleEncodeSchema memory) {
        ParamDescriptor[] memory p = new ParamDescriptor[](2);
        p[0] = ParamDescriptor({
            name: "opener",
            abiType: "address",
            decimals: 0,
            optional: false,
            title: "Opener",
            defaultValue: "",
            hint: "The address that names the one round on Shoal that makes the first buy.",
            minValue: "",
            maxValue: ""
        });
        p[1] = ParamDescriptor({
            name: "sealedFor",
            abiType: "uint64",
            decimals: 0,
            optional: false,
            title: "Sealed for (seconds)",
            defaultValue: "86400",
            hint: "If the round has not bought by then, the token opens to everyone.",
            minValue: "1",
            maxValue: "1209600"
        });
        return ModuleEncodeSchema("trade", 2, p);
    }

    function getInitParams() external view override returns (bytes memory) {
        return _initParams;
    }
}
