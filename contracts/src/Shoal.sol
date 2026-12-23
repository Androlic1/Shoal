// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {ISemaphoreVerifier} from "@semaphore-protocol/contracts/interfaces/ISemaphoreVerifier.sol";
import {InternalLeanIMT, LeanIMTData} from "@zk-kit/lean-imt.sol/InternalLeanIMT.sol";
import {IOpenFourRegistry, IOpenFourCore, IOpenFourVault} from "./interfaces/IOpenFour.sol";

/// @title Shoal
/// @notice Many buyers, one buy, one price, and no public link between the
/// wallet that paid and the wallet that holds the tokens.
///
/// A round collects equal tickets for one OpenFour token until a set time.
/// Then anyone may run the round: the whole pot goes into OpenFour in a single
/// buy, so every ticket pays the same price and nobody gains by being first.
/// Each ticket is a Semaphore identity commitment. Its owner later proves, in
/// zero knowledge, that they hold one of the round's tickets and takes that
/// ticket's share to any address. The proof does not say which ticket.
///
/// What the chain shows: which wallet bought how many tickets, the one buy,
/// the share per ticket, and every claim with its receiving address.
/// What it does not show: which ticket a claim belongs to.
///
/// There is no owner, no upgrade and no pause. Every rule is in this file.
contract Shoal {
    using InternalLeanIMT for LeanIMTData;

    // ------------------------------------------------------------------ types

    enum State {
        None, // no such round
        Open, // tickets are being sold
        Ready, // sale closed, the buy can be run
        Bought, // the buy was made, shares can be claimed
        Failed // the buy was not made in time, tickets are paid back
    }

    struct Round {
        address token;
        address core; // the OpenFour Core this round buys from
        address quote; // what tickets are paid in: zero for the native coin, else the token's quote asset
        address creator;
        address runner; // who alone may make the buy in its first minutes; zero for anyone
        uint64 commitEnd; // tickets are sold before this time
        uint64 executeEnd; // the buy must be made before this time
        uint32 minTickets;
        uint32 maxTickets;
        uint32 maxPerWallet; // the most tickets one wallet may buy; zero for no limit
        uint32 minWallets; // the buy is made only if at least this many wallets took tickets
        uint32 wallets; // how many different wallets have taken tickets
        uint32 tickets;
        uint32 spent; // tickets claimed or paid back
        bool bought;
        uint256 ticketSize; // what one ticket costs, in the native coin or the quote asset
        uint256 minTokensPerTicket; // price limit: the buy fails below this
        uint256 tokensPerTicket; // set by the buy
        uint256 backPerTicket; // what the buy left unspent, set by the buy
    }

    /// A Semaphore proof, as @semaphore-protocol/proof produces it.
    struct Proof {
        uint256 merkleTreeDepth;
        uint256 merkleTreeRoot;
        uint256 nullifier;
        uint256 message;
        uint256 scope;
        uint256[8] points;
    }

    // -------------------------------------------------------------- constants

    /// A relayer may be paid at most this part of a ticket's share.
    uint256 public constant MAX_FEE_BPS = 1_000;
    uint256 public constant MAX_COMMIT_TIME = 30 days;
    uint256 public constant MIN_EXECUTE_TIME = 10 minutes;
    /// How long after the sale closes only the round's runner may make the buy.
    uint256 public constant RUNNER_TIME = 5 minutes;
    uint256 public constant MAX_EXECUTE_TIME = 7 days;
    /// With the empty first leaf this fills a tree of depth 12, which keeps the
    /// tree cheap to rebuild and the proof quick to make in a browser.
    uint32 public constant MAX_TICKETS = 4_095;
    /// One wallet call buys at most this many tickets.
    uint256 public constant MAX_TICKETS_PER_CALL = 32;

    /// The first leaf of every round's tree. It is a hash of a fixed text, so
    /// nobody knows an identity behind it and it can never be spent. It is there
    /// so that a round with a single ticket still has a tree a proof can use,
    /// and that ticket can be paid back.
    uint256 public constant EMPTY_LEAF = uint256(keccak256("shoal.empty-leaf")) >> 8;

    uint8 private constant ACTION_CLAIM = 1;
    uint8 private constant ACTION_REFUND = 2;

    IOpenFourRegistry public immutable registry;
    ISemaphoreVerifier public immutable verifier;

    // ------------------------------------------------------------------ state

    uint256 public roundCount;
    /// The round whose buy is being made right now, zero at any other time.
    /// A trade module on OpenFour reads it to tell which round is buying.
    uint256 public buying;
    mapping(uint256 => Round) private _rounds;
    mapping(uint256 => LeanIMTData) private _trees;
    /// round => its tickets in order, so that anyone can rebuild the tree from
    /// the contract alone, without an indexer.
    mapping(uint256 => uint256[]) private _tickets;
    /// round => nullifier => used. One ticket is spent once: claimed or paid back.
    /// Who paid for each ticket, in ticket order. Public on chain anyway; kept
    /// readable so that a holder's own disclosure can be checked without logs.
    mapping(uint256 => address[]) private _payers;
    /// Where each spent ticket's payout went, by nullifier. Zero if unspent.
    mapping(uint256 => mapping(uint256 => address)) private _paidTo;
    /// round => wallet => tickets it bought, for the per-wallet limit.
    mapping(uint256 => mapping(address => uint32)) private _boughtBy;

    /// token => creator => a round that creator opened for the token has made
    /// its buy. A trade module reads it to know that a launch has opened.
    mapping(address => mapping(address => bool)) public opened;

    uint256 private _lock = 1;

    // ----------------------------------------------------------------- events

    event RoundCreated(
        uint256 indexed id,
        address indexed token,
        address indexed creator,
        uint256 ticketSize,
        uint256 minTokensPerTicket,
        uint32 minTickets,
        uint32 maxTickets,
        uint64 commitEnd,
        uint64 executeEnd,
        address quote,
        uint32 maxPerWallet,
        uint32 minWallets,
        address runner
    );
    event Ticket(uint256 indexed id, uint256 indexed index, uint256 commitment, address indexed buyer);
    event Bought(
        uint256 indexed id,
        uint256 tickets,
        uint256 spent,
        uint256 tokensBought,
        uint256 tokensPerTicket,
        uint256 backPerTicket
    );
    event Claimed(
        uint256 indexed id,
        uint256 nullifier,
        address indexed to,
        address indexed relayer,
        uint256 tokens,
        uint256 feeTokens,
        uint256 back,
        uint256 gift
    );
    event Refunded(
        uint256 indexed id, uint256 nullifier, address indexed to, address indexed relayer, uint256 amount, uint256 fee
    );

    // ----------------------------------------------------------------- errors

    error NotAnOpenFourToken();
    error TokenNotTradable();
    error WalletLimit();
    error RunnerOnly(uint256 openToAllAt);
    error BadTimes();
    error BadTicketCount();
    error BadTicketSize();
    error WrongState(State state);
    error WrongValue();
    error RoundFull();
    error TooManyTickets();
    error NotEnoughTickets();
    error NothingBought();
    error WrongScope();
    error WrongRoot();
    error WrongDepth();
    error WrongMessage();
    error TicketAlreadySpent();
    error InvalidProof();
    error FeeTooHigh();
    error NoRecipient();
    error TransferFailed();
    error Reentered();

    // ------------------------------------------------------------ constructor

    constructor(IOpenFourRegistry registry_, ISemaphoreVerifier verifier_) {
        registry = registry_;
        verifier = verifier_;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentered();
        _lock = 2;
        _;
        _lock = 1;
    }

    /// Native coin that OpenFour does not spend comes back here during the buy.
    receive() external payable {}

    // ------------------------------------------------------------------ rounds

    /// Opens a round for an OpenFour token that is trading. Tickets are paid in
    /// what the token is priced in: the chain's native coin, or the token's
    /// quote asset if it has another one, as Stock Meme tokens do. Anyone may
    /// open a round; the creator gets nothing and decides nothing after this call.
    /// @param minTokensPerTicket the price limit. The buy is made only if every
    ///        ticket gets at least this many tokens; otherwise the round fails
    ///        and tickets are paid back in full.
    /// @param maxPerWallet the most tickets one wallet may buy, zero for no
    ///        limit. It makes taking a large part of a round cost many wallets.
    /// @param minWallets the fewest different wallets that must take tickets
    ///        for the buy to be made, zero for no rule. A claim hides among the
    ///        round's tickets, so a round few wallets paid into hides little;
    ///        below this number the round fails and tickets are paid back.
    ///        It needs a limit per wallet tight enough that fewer wallets
    ///        cannot take every ticket, or one wallet could fail the round
    ///        at no cost by filling it.
    /// @param runner who alone may make the buy for the first RUNNER_TIME
    ///        after the sale closes, zero for anyone at once. `execute` is
    ///        open to all, so a contract could buy, make the round's buy and
    ///        sell in one transaction, taking what the price limit allows. A
    ///        runner that sends the buy privately leaves no such opening. If
    ///        the runner does nothing, anyone may make the buy afterwards.
    function createRound(
        address token,
        uint256 ticketSize,
        uint256 minTokensPerTicket,
        uint32 minTickets,
        uint32 maxTickets,
        uint64 commitEnd,
        uint64 executeEnd,
        uint32 maxPerWallet,
        uint32 minWallets,
        address runner
    ) external returns (uint256 id) {
        address core = registry.openFourCore();
        address quote = _requireTradable(core, token);
        if (ticketSize == 0 || minTokensPerTicket == 0) revert BadTicketSize();
        // A Semaphore tree needs two leaves, and one ticket alone hides nothing.
        if (minTickets < 2 || maxTickets < minTickets || maxTickets > MAX_TICKETS) revert BadTicketCount();
        // With a least number of wallets, fewer wallets must not be able to take every ticket.
        if (minWallets != 0 && (maxPerWallet == 0 || uint256(maxPerWallet) * (minWallets - 1) >= maxTickets)) {
            revert BadTicketCount();
        }
        if (commitEnd <= block.timestamp || commitEnd > block.timestamp + MAX_COMMIT_TIME) revert BadTimes();
        if (executeEnd < commitEnd + MIN_EXECUTE_TIME || executeEnd > commitEnd + MAX_EXECUTE_TIME) revert BadTimes();

        id = ++roundCount;
        Round storage r = _rounds[id];
        r.token = token;
        r.core = core;
        r.quote = quote;
        r.maxPerWallet = maxPerWallet;
        r.minWallets = minWallets;
        r.runner = runner;
        r.creator = msg.sender;
        r.commitEnd = commitEnd;
        r.executeEnd = executeEnd;
        r.minTickets = minTickets;
        r.maxTickets = maxTickets;
        r.ticketSize = ticketSize;
        r.minTokensPerTicket = minTokensPerTicket;
        _trees[id]._insert(EMPTY_LEAF);

        emit RoundCreated(
            id,
            token,
            msg.sender,
            ticketSize,
            minTokensPerTicket,
            minTickets,
            maxTickets,
            commitEnd,
            executeEnd,
            quote,
            maxPerWallet,
            minWallets,
            runner
        );
    }

    /// Buys one ticket per commitment. A commitment is the public part of a
    /// Semaphore identity; whoever knows the identity owns the ticket.
    function buyTickets(uint256 id, uint256[] calldata commitments) external payable nonReentrant {
        Round storage r = _rounds[id];
        State s = _state(r);
        if (s != State.Open) revert WrongState(s);
        uint256 n = commitments.length;
        if (n == 0 || n > MAX_TICKETS_PER_CALL) revert TooManyTickets();
        if (uint256(r.tickets) + n > r.maxTickets) revert RoundFull();
        uint256 mine = _boughtBy[id][msg.sender];
        if (mine == 0) r.wallets += 1;
        mine += n;
        if (r.maxPerWallet != 0 && mine > r.maxPerWallet) revert WalletLimit();
        _boughtBy[id][msg.sender] = uint32(mine);
        if (r.quote == address(0)) {
            if (msg.value != n * r.ticketSize) revert WrongValue();
        } else {
            if (msg.value != 0) revert WrongValue();
            _pull(r.quote, msg.sender, n * r.ticketSize);
        }

        LeanIMTData storage tree = _trees[id];
        uint256 index = r.tickets;
        for (uint256 i; i < n; ++i) {
            // The tree refuses zero, values outside the field, and repeats.
            tree._insert(commitments[i]);
            _tickets[id].push(commitments[i]);
            _payers[id].push(msg.sender);
            emit Ticket(id, index + i, commitments[i], msg.sender);
        }
        r.tickets = uint32(index + n);
    }

    /// Makes the round's one buy. Anyone may call it once the sale has closed.
    /// The whole pot is offered to OpenFour; the price limit set at creation is
    /// the least the round accepts, so a caller cannot make it buy worse.
    function execute(uint256 id) external nonReentrant {
        Round storage r = _rounds[id];
        State s = _state(r);
        if (s != State.Ready) revert WrongState(s);
        if (r.runner != address(0) && msg.sender != r.runner && block.timestamp < r.commitEnd + RUNNER_TIME) {
            revert RunnerOnly(r.commitEnd + RUNNER_TIME);
        }

        uint256 tickets = r.tickets;
        uint256 pot = tickets * r.ticketSize;
        uint256 minOut = tickets * r.minTokensPerTicket;

        uint256 tokensBefore = _balanceOf(r.token);
        address quote = r.quote;
        uint256 heldBefore = quote == address(0) ? address(this).balance : _balanceOf(quote);
        buying = id;
        if (quote == address(0)) {
            IOpenFourCore(r.core).buyByBudget{value: pot}(r.token, pot, minOut, 0, "");
        } else {
            // The Core takes what it spends from this allowance, which is then withdrawn.
            _approve(quote, r.core, pot);
            IOpenFourCore(r.core).buyByBudget(r.token, pot, minOut, 0, "");
            _approve(quote, r.core, 0);
        }
        buying = 0;
        uint256 bought = _balanceOf(r.token) - tokensBefore;
        // What the contract holds now, against what it held less the pot, is
        // what OpenFour left unspent.
        uint256 back = (quote == address(0) ? address(this).balance : _balanceOf(quote)) - (heldBefore - pot);

        // Counted on what arrived, so a token that takes a cut on transfer
        // cannot make the round promise more than it holds.
        if (bought < minOut) revert NothingBought();

        r.bought = true;
        opened[r.token][r.creator] = true;
        r.tokensPerTicket = bought / tickets;
        r.backPerTicket = back / tickets;

        // Anything sent to the contract during the buy counts as left over, so it can exceed the pot.
        emit Bought(id, tickets, back > pot ? 0 : pot - back, bought, r.tokensPerTicket, r.backPerTicket);
    }

    // ------------------------------------------------------------------ spend

    /// Takes one ticket's share to `to`. The proof shows the caller's ticket is
    /// one of the round's without showing which. `relayer`, `feeTokens` and
    /// `gift` are part of what the proof signs, so whoever sends the transaction
    /// cannot change them or the recipient.
    ///
    /// What the buy left unspent comes with it, in what the tickets were paid
    /// in. `gift` is native coin the sender adds for `to`, so that a new address can
    /// pay network fees without ever being funded from its owner's old wallet.
    /// A relayer adds it and is paid for it inside `feeTokens`.
    function claim(uint256 id, Proof calldata proof, address to, address relayer, uint256 feeTokens, uint256 gift)
        external
        payable
        nonReentrant
    {
        Round storage r = _rounds[id];
        State s = _state(r);
        if (s != State.Bought) revert WrongState(s);
        if (to == address(0)) revert NoRecipient();
        if (msg.value != gift) revert WrongValue();
        uint256 share = r.tokensPerTicket;
        if (feeTokens > (share * MAX_FEE_BPS) / 10_000 || (relayer == address(0) && feeTokens != 0)) {
            revert FeeTooHigh();
        }

        _spend(id, r, proof, messageFor(ACTION_CLAIM, to, relayer, feeTokens, gift), to);

        uint256 back = r.backPerTicket;
        emit Claimed(id, proof.nullifier, to, relayer, share - feeTokens, feeTokens, back, gift);

        _sendToken(r.token, to, share - feeTokens);
        if (feeTokens != 0) _sendToken(r.token, relayer, feeTokens);
        if (r.quote == address(0)) {
            if (back + gift != 0) _sendNative(to, back + gift);
        } else {
            if (back != 0) _sendToken(r.quote, to, back);
            if (gift != 0) _sendNative(to, gift);
        }
    }

    /// Pays one ticket back from a round whose buy was never made.
    function refund(uint256 id, Proof calldata proof, address to, address relayer, uint256 fee) external nonReentrant {
        Round storage r = _rounds[id];
        State s = _state(r);
        if (s != State.Failed) revert WrongState(s);
        if (to == address(0)) revert NoRecipient();
        uint256 amount = r.ticketSize;
        if (fee > (amount * MAX_FEE_BPS) / 10_000 || (relayer == address(0) && fee != 0)) revert FeeTooHigh();

        _spend(id, r, proof, messageFor(ACTION_REFUND, to, relayer, fee, 0), to);

        emit Refunded(id, proof.nullifier, to, relayer, amount - fee, fee);

        if (r.quote == address(0)) {
            _sendNative(to, amount - fee);
            if (fee != 0) _sendNative(relayer, fee);
        } else {
            _sendToken(r.quote, to, amount - fee);
            if (fee != 0) _sendToken(r.quote, relayer, fee);
        }
    }

    /// True if `proof` shows that its maker holds a ticket of round `id`, for
    /// any scope other than the round's spend scope. An application picks its
    /// own scope and message, for example to let ticket holders into a group
    /// once each. Reads only; nothing is spent or recorded.
    ///
    /// The spend scope is refused here on purpose: a proof under it carries the
    /// very nullifier the claim will show, and would tie the two together.
    function isBacker(uint256 id, Proof calldata proof) external view returns (bool) {
        Round storage r = _rounds[id];
        State s = _state(r);
        if (s == State.None || s == State.Open) return false;
        if (proof.scope == spendScope(id)) return false;
        LeanIMTData storage tree = _trees[id];
        if (proof.merkleTreeRoot != tree._root() || proof.merkleTreeDepth != tree.depth) return false;
        return _verify(proof);
    }

    // ------------------------------------------------------------------ views

    function stateOf(uint256 id) external view returns (State) {
        return _state(_rounds[id]);
    }

    /// The token of a round and who opened it; read by the SealedOpening module.
    function openerOf(uint256 id) external view returns (address token, address creator) {
        Round storage r = _rounds[id];
        return (r.token, r.creator);
    }

    /// How many tickets of a round a wallet has bought.
    function boughtBy(uint256 id, address wallet) external view returns (uint32) {
        return _boughtBy[id][wallet];
    }

    function roundOf(uint256 id) external view returns (Round memory) {
        return _rounds[id];
    }

    /// The round's tree as the proofs must name it: its root, its depth and
    /// its number of leaves, which is the tickets plus the empty first leaf.
    /// Fixed once the sale closes.
    function treeOf(uint256 id) external view returns (uint256 root, uint256 depth, uint256 size) {
        LeanIMTData storage tree = _trees[id];
        return (tree.size == 0 ? 0 : tree._root(), tree.depth, tree.size);
    }

    /// The round's tickets from `start`, at most `count` of them, in the order
    /// they were bought. With the empty first leaf in front, these are the
    /// leaves of the round's tree.
    /// Whether a ticket with this nullifier has been paid out in this round.
    function nullifierUsed(uint256 id, uint256 nullifier) external view returns (bool) {
        return _paidTo[id][nullifier] != address(0);
    }

    /// The address a spent ticket's payout went to; zero if it is unspent.
    function paidTo(uint256 id, uint256 nullifier) external view returns (address) {
        return _paidTo[id][nullifier];
    }

    /// The wallet that paid for the ticket at `index` of a round.
    function payerOf(uint256 id, uint256 index) external view returns (address) {
        return _payers[id][index];
    }

    function ticketsOf(uint256 id, uint256 start, uint256 count) external view returns (uint256[] memory out) {
        uint256[] storage all = _tickets[id];
        uint256 end = start + count;
        if (end > all.length) end = all.length;
        if (start >= end) return new uint256[](0);
        out = new uint256[](end - start);
        for (uint256 i = start; i < end; ++i) {
            out[i - start] = all[i];
        }
    }

    /// The scope under which a ticket is spent. It names the chain, this
    /// contract and the round, so a proof made for one round is useless in
    /// another round, another deployment or another chain.
    function spendScope(uint256 id) public view returns (uint256) {
        return uint256(keccak256(abi.encode("shoal.spend", block.chainid, address(this), id)));
    }

    /// What a spend proof must sign. `gift` is zero for a refund.
    function messageFor(uint8 action, address to, address relayer, uint256 fee, uint256 gift)
        public
        pure
        returns (uint256)
    {
        return uint256(keccak256(abi.encode(action, to, relayer, fee, gift)));
    }

    // -------------------------------------------------------------- internals

    function _state(Round storage r) private view returns (State) {
        if (r.token == address(0)) return State.None;
        if (r.bought) return State.Bought;
        if (block.timestamp < r.commitEnd) return State.Open;
        if (r.tickets < r.minTickets || r.wallets < r.minWallets) return State.Failed;
        if (block.timestamp < r.executeEnd) return State.Ready;
        return State.Failed;
    }

    function _spend(uint256 id, Round storage r, Proof calldata proof, uint256 message, address to) private {
        if (proof.scope != spendScope(id)) revert WrongScope();
        if (proof.message != message) revert WrongMessage();
        LeanIMTData storage tree = _trees[id];
        if (proof.merkleTreeRoot != tree._root()) revert WrongRoot();
        if (proof.merkleTreeDepth != tree.depth) revert WrongDepth();
        if (_paidTo[id][proof.nullifier] != address(0)) revert TicketAlreadySpent();
        if (!_verify(proof)) revert InvalidProof();
        _paidTo[id][proof.nullifier] = to;
        r.spent += 1;
    }

    function _verify(Proof calldata proof) private view returns (bool) {
        if (proof.merkleTreeDepth == 0 || proof.merkleTreeDepth > 32) return false;
        return verifier.verifyProof(
            [proof.points[0], proof.points[1]],
            [[proof.points[2], proof.points[3]], [proof.points[4], proof.points[5]]],
            [proof.points[6], proof.points[7]],
            [proof.merkleTreeRoot, proof.nullifier, _field(proof.message), _field(proof.scope)],
            proof.merkleTreeDepth
        );
    }

    /// Semaphore's own reduction of a message or scope into the proof's field.
    function _field(uint256 value) private pure returns (uint256) {
        return uint256(keccak256(abi.encodePacked(value))) >> 8;
    }

    /// Checks that OpenFour is trading the token and returns what tickets are
    /// paid in: zero for the native coin, else the token's quote asset.
    function _requireTradable(address core, address token) private view returns (address quote) {
        (,,,,,,,,, address quoteAsset, address vault,,,,,,, bool exists, bool paused,) =
            IOpenFourCore(core).tokens(token);
        if (!exists) revert NotAnOpenFourToken();
        if (paused || IOpenFourVault(vault).phase() != 1) revert TokenNotTradable();
        return quoteAsset == IOpenFourCore(core).wrappedNative() ? address(0) : quoteAsset;
    }

    function _balanceOf(address token) private view returns (uint256) {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || data.length < 32) revert TransferFailed();
        return abi.decode(data, (uint256));
    }

    function _sendToken(address token, address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    /// Takes `amount` of `token` from `from`. A token that delivers less than
    /// it was asked for is refused, so a ticket is always worth its size.
    function _pull(address token, address from, uint256 amount) private {
        uint256 before = _balanceOf(token);
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0x23b872dd, from, address(this), amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
        if (_balanceOf(token) - before != amount) revert TransferFailed();
    }

    function _approve(address token, address spender, uint256 amount) private {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0x095ea7b3, spender, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _sendNative(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
