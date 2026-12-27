// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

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
    function roundOf(uint256 id) external view returns (ShoalRound memory);
    /// The round's tree of private invitations: all zero if it has none.
    function invitationTreeOf(uint256 id) external view returns (uint256 root, uint256 depth, uint256 size);
}

interface IRosters {
    function keeperOf(uint256 id) external view returns (address);
    /// The root of the roster's list as it is now; zero while it has no member.
    function rootOf(uint256 id) external view returns (uint256);
}

/// A round as Shoal's `roundOf` returns it. The module reads the terms the
/// round was opened with, none of which Shoal lets anyone change.
struct ShoalRound {
    address token;
    address core;
    address quote;
    address creator;
    address runner;
    uint64 commitEnd;
    uint64 executeEnd;
    uint32 minTickets; // the buy is made only if at least this many tickets are sold
    uint32 maxTickets;
    uint32 maxPerWallet; // the most tickets one wallet may buy; zero for no limit
    uint32 minWallets; // the buy is made only if at least this many wallets took tickets
    uint32 wallets;
    uint32 tickets;
    uint32 spent;
    bool bought;
    uint32 invited;
    uint32 invitations;
    uint32 claimDelay; // seconds after the buy before the first part can be claimed
    uint8 parts; // a ticket's share is released in this many equal parts
    uint32 partInterval; // seconds between one part and the next
    uint64 boughtAt;
    uint256 ticketSize;
    uint256 minTokensPerTicket;
    uint256 tokensPerTicket;
    uint256 backPerTicket;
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
///
/// Not every round can be named. A sealed launch hands the whole first buy
/// to one round, so the module accepts only a round whose own terms, which
/// Shoal enforces and nobody can change, keep that buy from being a few
/// wallets' and from being sold at once:
///   - the round buys only if at least MIN_WALLETS different wallets took tickets;
///   - no wallet may take more than one part in MAX_SHARE_DIVISOR of the
///     fewest tickets the round buys with, so of any round that buys;
///   - a ticket's share is released in at least MIN_PARTS equal parts, the
///     last of them no sooner than MIN_RELEASE_TIME after the buy;
///   - the round can buy only while the token is sealed: the time in which
///     Shoal lets it buy ends no later than the sealed time. Otherwise the
///     token would open to everyone first, and a round that buys after its
///     opener is no opening round.
/// A wallet is not a person: one owner can hold many wallets, and these
/// rules do not stop that. They set what it takes, and the wallets that paid
/// for tickets stay public on Shoal for anyone to examine.
///
/// A launch can also be bound to a roster: a list of members kept by an
/// address other than the opener's, on `Rosters`. The roster is named when
/// the token is created and never changes. The opening round of such a
/// launch must carry the roster's list and nothing else: no wallet invited
/// by address, and private invitations that are exactly the roster's codes
/// in the roster's order, every member the roster has at the moment the
/// round is named. The list is checked when the round is named and again
/// inside the round's buy, so a code the opener adds afterwards keeps the
/// round from buying. The round must also have room for every member: a
/// limit for one wallet, and as many tickets as all members taking that
/// limit, so that no member is left without a ticket because others were
/// quicker. And its tickets must stay on sale for `MIN_ROSTER_SALE` from the
/// naming, so that it cannot be opened and closed before members can act.
/// Each member can then take tickets from one wallet, up to the round's
/// limit, and the chain does not learn which member it was. The opener
/// chooses the roster and nothing on it. A member the keeper adds after the
/// naming is not in this launch.
contract SealedOpening is IOpenFourTradeModule, IOpenFourModuleSchema {
    /// The longest a launch may stay sealed.
    uint64 public constant MAX_SEALED_TIME = 14 days;

    /// The fewest different wallets an opening round must need before it buys.
    uint32 public constant MIN_WALLETS = 10;
    /// No wallet may take more than one part in this many of the fewest
    /// tickets an opening round buys with: a tenth.
    uint32 public constant MAX_SHARE_DIVISOR = 10;
    /// The fewest equal parts an opening round releases a ticket's share in.
    uint8 public constant MIN_PARTS = 2;
    /// The last part of a share opens no sooner than this after the buy.
    uint32 public constant MIN_RELEASE_TIME = 1 hours;
    /// A round that carries a roster sells its tickets for at least this long after it is named.
    uint64 public constant MIN_ROSTER_SALE = 10 minutes;

    /// Returned to the Core as the reason for a refusal.
    error SealedUntilTheOpeningRound(uint64 sealedUntil);
    error NotTheOpener();
    error OpeningRoundAlreadyNamed(uint256 id);
    error NotTheOpenersRoundForThisToken();
    error RoundIsNotSelling();
    error OpeningRoundNeedsMoreWallets(uint32 minWallets, uint32 needed);
    error OpeningRoundWalletShareTooLarge(uint32 maxPerWallet, uint32 minTickets);
    error OpeningRoundReleasesTooFast(uint8 parts, uint256 lastPartAfter);
    error OpeningRoundCanBuyAfterTheSeal(uint64 buysUntil, uint64 sealedUntil);
    error OpeningRoundInvitesByAddress(uint32 invited);
    error OpeningRoundIsNotTheRoster(uint256 roster, uint256 listRoot);
    error OpeningRoundHasNoRoomForTheRoster(uint32 members, uint32 maxPerWallet, uint32 maxTickets);
    error OpeningRoundSellsTooBriefly(uint64 sellsUntil, uint64 earliest);

    /// The opener named the one round whose buy opens the launch.
    event OpeningRoundNamed(uint256 indexed id);

    uint8 private constant ROUND_OPEN = 1;
    uint8 private constant ROUND_BOUGHT = 3;

    struct Params {
        address opener; // who may open the round on Shoal
        uint64 sealedFor; // seconds from creation after which the token opens anyway
        uint256 roster; // the roster whose members alone take tickets in the opening round; zero for none
    }

    address public boundToken;
    address public fourCore;
    address public opener;
    uint64 public sealedUntil;
    /// The one round on Shoal that may make the first buy. Zero until the
    /// opener names it; fixed from then on.
    uint256 public openingRound;
    /// The roster this launch is bound to, on `rosters`; zero for none.
    uint256 public roster;
    /// The root of the opening round's list when it was named: a root the
    /// roster had. The round buys only while its list still has this root.
    uint256 public rosterRoot;

    bool private _initialized;
    bytes private _initParams;
    string private _moduleVersion;

    /// The Shoal contract whose rounds open launches. It is fixed in the
    /// module's code and is the same for every copy, so a creator cannot
    /// point a launch at a look-alike that lets a chosen wallet in first: a
    /// token that carries this module is sealed by this Shoal and no other.
    address public immutable shoal;
    /// The contract whose rosters a launch can be bound to, fixed in the
    /// module's code for the same reason.
    address public immutable rosters;

    /// The implementation itself is never a module; only its copies are.
    constructor(address shoal_, address rosters_) {
        require(shoal_.code.length != 0, "SealedOpening: shoal is not a contract");
        require(rosters_.code.length != 0, "SealedOpening: rosters is not a contract");
        shoal = shoal_;
        rosters = rosters_;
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
        if (p.roster != 0) {
            address keeper = IRosters(rosters).keeperOf(p.roster);
            require(keeper != address(0), "SealedOpening: no such roster");
            // A roster the opener keeps would be the opener's own list under another name.
            require(keeper != p.opener, "SealedOpening: the opener keeps the roster");
        }

        boundToken = token;
        fourCore = fourCore_;
        opener = p.opener;
        sealedUntil = uint64(block.timestamp) + p.sealedFor;
        roster = p.roster;
        _initParams = params;
        _moduleVersion = moduleVersion_;
    }

    function descriptor() external view override returns (bytes8 tagId, string memory tag, string memory version) {
        tag = "module.trade.shoal_sealed_opening_v6";
        return (bytes8(keccak256(bytes(tag))), tag, _moduleVersion);
    }

    /// Names the opening round. Only the opener may, only once, and only a
    /// round that the opener created on Shoal for this token and whose
    /// tickets are still being sold: a round that has closed, bought or
    /// failed cannot be named. The round's terms must also meet the rules for
    /// an opening round, see `meetsOpeningRules`, the last of which is that
    /// the round cannot buy once the sealed time has run out. If the named
    /// round later fails, no other round takes its place, and the token opens
    /// to everyone when the sealed time runs out.
    function nameOpeningRound(uint256 id) external {
        if (msg.sender != opener) revert NotTheOpener();
        if (openingRound != 0) revert OpeningRoundAlreadyNamed(openingRound);
        (address token, address creator) = IShoalRounds(shoal).openerOf(id);
        if (id == 0 || token != boundToken || creator != opener) revert NotTheOpenersRoundForThisToken();
        if (IShoalRounds(shoal).stateOf(id) != ROUND_OPEN) revert RoundIsNotSelling();
        ShoalRound memory r = IShoalRounds(shoal).roundOf(id);
        _checkOpeningRules(r);
        if (roster != 0) rosterRoot = _checkRoster(id, r);
        openingRound = id;
        emit OpeningRoundNamed(id);
    }

    /// Whether a round's terms meet the rules for an opening round of this
    /// token, and its list is the roster's if the launch is bound to one.
    /// Says nothing of who opened it or for which token.
    function meetsOpeningRules(uint256 id) external view returns (bool) {
        ShoalRound memory r = IShoalRounds(shoal).roundOf(id);
        return r.minWallets >= MIN_WALLETS && _shareIsCapped(r) && r.parts >= MIN_PARTS
            && _lastPartAfter(r) >= MIN_RELEASE_TIME && r.executeEnd <= sealedUntil
            && (roster == 0 || _carriesRoster(id, r));
    }

    /// The root of the round's list, if the round meets the rules of a roster
    /// launch; refused otherwise. The list must be the roster's as it is now,
    /// not as it once was: an opener who copied it before the keeper added
    /// members must copy the rest before naming the round.
    function _checkRoster(uint256 id, ShoalRound memory r) private view returns (uint256 root) {
        if (r.invited != 0) revert OpeningRoundInvitesByAddress(r.invited);
        (root,,) = IShoalRounds(shoal).invitationTreeOf(id);
        if (root == 0 || root != IRosters(rosters).rootOf(roster)) revert OpeningRoundIsNotTheRoster(roster, root);
        if (!_hasRoomForAll(r)) revert OpeningRoundHasNoRoomForTheRoster(r.invitations, r.maxPerWallet, r.maxTickets);
        uint64 earliest = uint64(block.timestamp) + MIN_ROSTER_SALE;
        if (r.commitEnd < earliest) revert OpeningRoundSellsTooBriefly(r.commitEnd, earliest);
    }

    /// Whether every member can take the limit for one wallet whatever the others take.
    function _hasRoomForAll(ShoalRound memory r) private pure returns (bool) {
        return r.maxPerWallet != 0 && uint256(r.invitations) * r.maxPerWallet <= r.maxTickets;
    }

    /// For the round already named: whether its list is still the one it was
    /// named with. For any other: whether it could be named now.
    function _carriesRoster(uint256 id, ShoalRound memory r) private view returns (bool) {
        if (r.invited != 0) return false;
        (uint256 root,,) = IShoalRounds(shoal).invitationTreeOf(id);
        if (openingRound != 0 && id == openingRound) return root == rosterRoot;
        return root != 0 && root == IRosters(rosters).rootOf(roster) && _hasRoomForAll(r)
            && r.commitEnd >= uint64(block.timestamp) + MIN_ROSTER_SALE;
    }

    function _checkOpeningRules(ShoalRound memory r) private view {
        if (r.minWallets < MIN_WALLETS) revert OpeningRoundNeedsMoreWallets(r.minWallets, MIN_WALLETS);
        if (!_shareIsCapped(r)) revert OpeningRoundWalletShareTooLarge(r.maxPerWallet, r.minTickets);
        if (r.parts < MIN_PARTS || _lastPartAfter(r) < MIN_RELEASE_TIME) {
            revert OpeningRoundReleasesTooFast(r.parts, _lastPartAfter(r));
        }
        // Shoal lets a round buy at any moment before `executeEnd` and at none
        // from it on. The seal ends at `sealedUntil`. So a round whose
        // `executeEnd` is no later can never buy into a token that has
        // already opened to everyone.
        if (r.executeEnd > sealedUntil) revert OpeningRoundCanBuyAfterTheSeal(r.executeEnd, sealedUntil);
    }

    /// A cap per wallet is set, and ten wallets at the cap cannot hold more
    /// than the fewest tickets the round buys with. So the round sells at
    /// least ten tickets, and no wallet holds more than a tenth of a round
    /// that buys.
    function _shareIsCapped(ShoalRound memory r) private pure returns (bool) {
        return r.maxPerWallet != 0 && uint256(r.maxPerWallet) * MAX_SHARE_DIVISOR <= r.minTickets;
    }

    /// Seconds from the buy to the moment the last part of a share opens.
    function _lastPartAfter(ShoalRound memory r) private pure returns (uint256) {
        return uint256(r.claimDelay) + (r.parts == 0 ? 0 : uint256(r.parts - 1) * r.partInterval);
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
        if (IShoalRounds(shoal).buying() != id) return false;
        // A launch bound to a roster opens only with the list the round was
        // named with. Shoal lets a round's opener add invitations while
        // tickets are sold; one more wallet or code changes what is read
        // here, and the round then does not buy.
        if (roster != 0) {
            (uint256 root,,) = IShoalRounds(shoal).invitationTreeOf(id);
            if (root != rosterRoot || IShoalRounds(shoal).roundOf(id).invited != 0) return false;
        }
        return true;
    }

    function moduleEncodeSchema() external pure override returns (ModuleEncodeSchema memory) {
        ParamDescriptor[] memory p = new ParamDescriptor[](3);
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
            hint: "If the round has not bought by then, the token opens to everyone. The opening round must close its buy by then.",
            minValue: "1",
            maxValue: "1209600"
        });
        p[2] = ParamDescriptor({
            name: "roster",
            abiType: "uint256",
            decimals: 0,
            optional: false,
            title: "Roster",
            defaultValue: "0",
            hint: "The number of a roster whose members alone take tickets in the opening round, kept by another address than the opener; 0 for none.",
            minValue: "0",
            maxValue: ""
        });
        return ModuleEncodeSchema("trade", 3, p);
    }

    function getInitParams() external view override returns (bytes memory) {
        return _initParams;
    }
}
