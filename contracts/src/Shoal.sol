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
        uint32 invited; // how many wallets are invited by address
        uint32 invitations; // how many invitations were given out privately, by commitment
        uint32 claimDelay; // seconds after the buy before shares can be claimed
        uint8 parts; // a ticket's share is released in this many equal parts, one or more
        uint32 partInterval; // seconds between one part and the next; zero for a single part
        uint64 boughtAt; // when the buy was made; zero until then
        uint256 ticketSize; // what one ticket costs, in the native coin or the quote asset
        uint256 minTokensPerTicket; // price limit: the buy fails below this
        uint256 tokensPerTicket; // set by the buy
        uint256 backPerTicket; // what the buy left unspent, set by the buy
    }

    /// The terms a round is opened with. None of them can be changed later.
    struct Terms {
        address token; // a token trading on OpenFour
        uint256 ticketSize; // what one ticket costs
        uint256 minTokensPerTicket; // price limit: the least every ticket accepts
        uint32 minTickets;
        uint32 maxTickets;
        uint64 commitEnd; // tickets are sold before this time
        uint64 executeEnd; // the buy must be made before this time
        uint32 maxPerWallet; // the most tickets one wallet may buy; zero for no limit
        uint32 minWallets; // the fewest different wallets that must take tickets; zero for no rule
        address runner; // who alone may make the buy in its first minutes; zero for anyone
        uint32 claimDelay; // seconds after the buy before the first part of a share can be claimed
        uint8 parts; // how many equal parts a share is released in, 1 to 8
        uint32 partInterval; // seconds from one part to the next; zero with a single part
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
    /// The longest a round may keep its shares back after the buy.
    uint256 public constant MAX_CLAIM_DELAY = 30 days;
    /// A share is released in at most this many parts.
    uint8 public constant MAX_PARTS = 8;
    /// The longest a round may take from its first part to its last.
    uint256 public constant MAX_RELEASE_TIME = 365 days;
    /// One call names at most this many invited wallets; `invite` adds more.
    uint256 public constant MAX_INVITES_PER_CALL = 300;
    /// One call adds at most this many private invitations; `invitePrivately` adds more.
    uint256 public constant MAX_INVITATIONS_PER_CALL = 100;
    /// With the empty first leaf this fills a tree of depth 12, which keeps the
    /// tree cheap to rebuild and the proof quick to make in a browser.
    uint32 public constant MAX_TICKETS = 4_095;
    /// One wallet call buys at most this many tickets.
    uint256 public constant MAX_TICKETS_PER_CALL = 32;

    /// The first leaf of every round's tree. It is a hash of a fixed text, so
    /// nobody knows an identity behind it and it can never be spent. It is there
    /// so that a round with a single ticket still has a tree a proof can use.
    uint256 public constant EMPTY_LEAF = uint256(keccak256("shoal.empty-leaf")) >> 8;

    uint8 private constant ACTION_CLAIM = 1;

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
    /// Who paid for each ticket, in ticket order. Public on chain anyway; kept
    /// readable so that a holder's own disclosure can be checked without logs.
    mapping(uint256 => address[]) private _payers;
    /// Where each claimed part of a ticket's share went, by nullifier. Zero if
    /// unclaimed. Every part of a ticket has a nullifier of its own.
    mapping(uint256 => mapping(uint256 => address)) private _paidTo;
    /// round => part => how many tickets have claimed that part.
    mapping(uint256 => mapping(uint256 => uint32)) private _partSpent;
    /// round => wallet => tickets it bought, for the per-wallet limit. Set to
    /// zero when a failed round pays the wallet back.
    mapping(uint256 => mapping(address => uint32)) private _boughtBy;

    /// round => wallet => invited. Read only for a round that has invitations.
    mapping(uint256 => mapping(address => bool)) private _invited;
    /// round => the tree of its private invitations: commitments the opener
    /// published, each the public half of a key only the invited person holds.
    mapping(uint256 => LeanIMTData) private _inviteTrees;
    /// round => its private invitations in order, so that the tree can be rebuilt.
    mapping(uint256 => uint256[]) private _invitations;
    /// round => every root the invitation tree has had. The list only grows,
    /// so a proof made before the opener added more invitations stays good.
    mapping(uint256 => mapping(uint256 => bool)) private _inviteRoots;
    /// round => the mark of an invitation that has been used => the wallet
    /// that used it. The mark says nothing about which invitation it was.
    mapping(uint256 => mapping(uint256 => address)) private _invitationUsedBy;

    uint256 private _lock = 1;

    // ----------------------------------------------------------------- events

    event RoundCreated(uint256 indexed id, address indexed token, address indexed creator, address quote, Terms terms);
    /// Wallets named as invited, at creation or later by the opener. One
    /// event per call, so that the whole list can be read from the logs.
    event Invited(uint256 indexed id, address[] wallets);
    /// Private invitations added to a round, by commitment.
    event InvitedPrivately(uint256 indexed id, uint256[] commitments);
    /// A private invitation was used for the first time, by `wallet`; `nullifier` is its mark.
    event InvitationUsed(uint256 indexed id, uint256 nullifier, address indexed wallet);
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
        uint8 part,
        uint256 nullifier,
        address indexed to,
        address indexed relayer,
        uint256 tokens,
        uint256 feeTokens,
        uint256 back,
        uint256 gift
    );
    event Refunded(uint256 indexed id, address indexed payer, uint256 tickets, uint256 amount);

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
    error NothingToRefund();
    error NotInvited();
    error NotInviteOnly();
    error NotTheOpener();
    error BadInviteCount();
    error TooFewInvited();
    error InvitationAlreadyUsed();
    error ClaimsNotOpen(uint256 openAt);
    error BadSchedule();
    error NoSuchPart();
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
    ///
    /// `minTokensPerTicket`: the price limit. The buy is made only if every
    /// ticket gets at least this many tokens; otherwise the round fails
    /// and tickets are paid back in full.
    /// `maxPerWallet`: the most tickets one wallet may buy, zero for no
    /// limit. It makes taking a large part of a round cost many wallets.
    /// `minWallets`: the fewest different wallets that must take tickets
    /// for the buy to be made, zero for no rule. A claim hides among the
    /// round's tickets, so a round few wallets paid into hides little;
    /// below this number the round fails and tickets are paid back.
    /// It needs a limit per wallet tight enough that fewer wallets
    /// cannot take every ticket, or one wallet could fail the round
    /// at no cost by filling it.
    /// `runner`: who alone may make the buy for the first RUNNER_TIME
    /// after the sale closes, zero for anyone at once. `execute` is
    /// open to all, so a contract could buy, make the round's buy and
    /// sell in one transaction, taking what the price limit allows. A
    /// runner that sends the buy privately leaves no such opening. If
    /// the runner does nothing, anyone may make the buy afterwards.
    /// `claimDelay`: seconds after the buy before a share can be claimed,
    /// zero for at once. Nobody who backed the round can sell in that
    /// time, and no claim comes right after the buy, where it would
    /// stand out. A failed round pays back without any wait.
    /// `parts` and `partInterval` release a ticket's share in equal parts: the
    /// first when claims open, each next one `partInterval` seconds after the
    /// one before. Every part is claimed with a proof of its own and can go to
    /// an address of its own. Those who backed the round then cannot sell
    /// everything on the first day, and are not shut out until the last.
    /// @param invited the only wallets that may buy tickets, or none. Where
    ///        being first to the tickets decides who holds a launch, a list
    ///        keeps bots from taking them all. The opener may add wallets with
    ///        `invite` while tickets are sold; a wallet is never taken off.
    /// @param invitations private invitations, or none: each is the commitment
    ///        of a key that an invited person made and sent to the opener.
    ///        Whoever holds such a key takes tickets from any wallet with
    ///        `buyTicketsInvited`, and the chain does not learn which
    ///        invitation it was. The opener may add more with
    ///        `invitePrivately` while tickets are sold.
    /// A round given neither list is open to all and stays so. With a least
    /// number of wallets, at least that many are invited, both lists together.
    function createRound(Terms calldata t, address[] calldata invited, uint256[] calldata invitations)
        external
        returns (uint256 id)
    {
        address core = registry.openFourCore();
        address quote = _requireTradable(core, t.token);
        if (t.ticketSize == 0 || t.minTokensPerTicket == 0) revert BadTicketSize();
        // A Semaphore tree needs two leaves, and one ticket alone hides nothing.
        if (t.minTickets < 2 || t.maxTickets < t.minTickets || t.maxTickets > MAX_TICKETS) revert BadTicketCount();
        // With a least number of wallets, fewer wallets must not be able to take every ticket.
        if (t.minWallets != 0 && (t.maxPerWallet == 0 || uint256(t.maxPerWallet) * (t.minWallets - 1) >= t.maxTickets))
        {
            revert BadTicketCount();
        }
        if (t.commitEnd <= block.timestamp || t.commitEnd > block.timestamp + MAX_COMMIT_TIME) revert BadTimes();
        if (t.executeEnd < t.commitEnd + MIN_EXECUTE_TIME || t.executeEnd > t.commitEnd + MAX_EXECUTE_TIME) {
            revert BadTimes();
        }
        if (t.claimDelay > MAX_CLAIM_DELAY) revert BadTimes();
        if (t.parts == 0 || t.parts > MAX_PARTS) revert BadSchedule();
        if (t.parts == 1
                ? t.partInterval != 0
                : (t.partInterval == 0 || uint256(t.parts - 1) * t.partInterval > MAX_RELEASE_TIME)) revert BadSchedule();

        id = ++roundCount;
        Round storage r = _rounds[id];
        r.token = t.token;
        r.core = core;
        r.quote = quote;
        r.maxPerWallet = t.maxPerWallet;
        r.minWallets = t.minWallets;
        r.runner = t.runner;
        r.creator = msg.sender;
        r.commitEnd = t.commitEnd;
        r.executeEnd = t.executeEnd;
        r.minTickets = t.minTickets;
        r.maxTickets = t.maxTickets;
        r.ticketSize = t.ticketSize;
        r.minTokensPerTicket = t.minTokensPerTicket;
        r.claimDelay = t.claimDelay;
        r.parts = t.parts;
        r.partInterval = t.partInterval;
        _trees[id]._insert(EMPTY_LEAF);
        if (invited.length != 0 || invitations.length != 0) {
            uint256 count;
            if (invited.length != 0) count = _invite(id, r, invited);
            if (invitations.length != 0) count += _invitePrivately(id, r, invitations);
            // A round that needs more wallets than may buy could never make its buy.
            if (count == 0 || count < t.minWallets) revert TooFewInvited();
        }

        emit RoundCreated(id, t.token, msg.sender, quote, t);
    }

    /// Adds invited wallets to a round that has a list, while its tickets are
    /// sold. Only the round's opener may, and only to widen the list: no
    /// wallet is taken off, and a round opened to all cannot be closed to a
    /// list afterwards.
    function invite(uint256 id, address[] calldata wallets) external {
        _invite(id, _openListed(id), wallets);
    }

    /// Adds private invitations to a round that has a list, on the same terms
    /// as `invite`. An invitation cannot be taken back.
    function invitePrivately(uint256 id, uint256[] calldata commitments) external {
        _invitePrivately(id, _openListed(id), commitments);
    }

    /// Buys one ticket per commitment. A commitment is the public part of a
    /// Semaphore identity; whoever knows the identity owns the ticket.
    function buyTickets(uint256 id, uint256[] calldata commitments) external payable nonReentrant {
        Round storage r = _rounds[id];
        State s = _state(r);
        if (s != State.Open) revert WrongState(s);
        if ((r.invited != 0 || r.invitations != 0) && !_invited[id][msg.sender]) revert NotInvited();
        _buy(id, r, commitments);
    }

    /// Buys tickets with a private invitation. `invitation` is a proof that
    /// the caller holds the key of one of the round's private invitations,
    /// without showing which. It signs the wallet that pays and the tickets it
    /// buys, so a proof seen before it is mined is of no use to another
    /// wallet. It carries a mark that is the same every time that invitation
    /// is used in this round: the first wallet to use an invitation is the
    /// only one that can use it again, so an invitation is good for one
    /// wallet, and that wallet for no more than the limit per wallet.
    function buyTicketsInvited(uint256 id, uint256[] calldata commitments, Proof calldata invitation)
        external
        payable
        nonReentrant
    {
        Round storage r = _rounds[id];
        State s = _state(r);
        if (s != State.Open) revert WrongState(s);
        if (r.invitations == 0) revert NotInvited();
        if (invitation.scope != invitationScope(id)) revert WrongScope();
        if (invitation.message != invitationMessage(msg.sender, commitments)) revert WrongMessage();
        if (!_inviteRoots[id][invitation.merkleTreeRoot]) revert WrongRoot();
        address usedBy = _invitationUsedBy[id][invitation.nullifier];
        if (usedBy != address(0) && usedBy != msg.sender) revert InvitationAlreadyUsed();
        if (!_verify(invitation)) revert InvalidProof();
        if (usedBy == address(0)) {
            _invitationUsedBy[id][invitation.nullifier] = msg.sender;
            emit InvitationUsed(id, invitation.nullifier, msg.sender);
        }
        _buy(id, r, commitments);
    }

    function _buy(uint256 id, Round storage r, uint256[] calldata commitments) private {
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
        r.boughtAt = uint64(block.timestamp);
        r.tokensPerTicket = bought / tickets;
        r.backPerTicket = back / tickets;

        // Anything sent to the contract during the buy counts as left over, so it can exceed the pot.
        emit Bought(id, tickets, back > pot ? 0 : pot - back, bought, r.tokensPerTicket, r.backPerTicket);
    }

    // ------------------------------------------------------------------ spend

    /// Takes one part of one ticket's share to `to`. The proof shows the
    /// caller's ticket is one of the round's without showing which. `relayer`,
    /// `feeTokens` and `gift` are part of what the proof signs, so whoever
    /// sends the transaction cannot change them or the recipient.
    ///
    /// A round releases a share in one part or in several. Each part has a
    /// scope of its own, so the proofs for two parts of one ticket carry marks
    /// that nothing connects: the parts can go to different addresses, and
    /// nobody can tell from the chain that they came from one ticket.
    ///
    /// The same part of what the buy left unspent comes with it, in what the
    /// tickets were paid in. `gift` is native coin the sender adds for `to`, so
    /// that a new address can pay network fees without ever being funded from
    /// its owner's old wallet. A relayer adds it and is paid for it inside
    /// `feeTokens`.
    ///
    /// No part is paid before its time: the buy's time plus the claim delay
    /// for the first, and one interval more for each part after it.
    function claim(
        uint256 id,
        uint8 part,
        Proof calldata proof,
        address to,
        address relayer,
        uint256 feeTokens,
        uint256 gift
    ) external payable nonReentrant {
        Round storage r = _rounds[id];
        State s = _state(r);
        if (s != State.Bought) revert WrongState(s);
        if (part >= r.parts) revert NoSuchPart();
        uint256 openAt = _partOpensAt(r, part);
        if (block.timestamp < openAt) revert ClaimsNotOpen(openAt);
        if (to == address(0)) revert NoRecipient();
        if (msg.value != gift) revert WrongValue();
        uint256 share = _partOf(r.tokensPerTicket, part, r.parts);
        if (feeTokens > (share * MAX_FEE_BPS) / 10_000 || (relayer == address(0) && feeTokens != 0)) {
            revert FeeTooHigh();
        }

        _spend(id, part, r, proof, messageFor(ACTION_CLAIM, to, relayer, feeTokens, gift), to);

        uint256 back = _partOf(r.backPerTicket, part, r.parts);
        emit Claimed(id, part, proof.nullifier, to, relayer, share - feeTokens, feeTokens, back, gift);

        _sendToken(r.token, to, share - feeTokens);
        if (feeTokens != 0) _sendToken(r.token, relayer, feeTokens);
        if (r.quote == address(0)) {
            if (back + gift != 0) _sendNative(to, back + gift);
        } else {
            if (back != 0) _sendToken(r.quote, to, back);
            if (gift != 0) _sendNative(to, gift);
        }
    }

    /// Pays back every ticket `payer` bought in a round whose buy was never
    /// made. The money goes only to the wallet that paid it, so a failed round
    /// cannot be used to move money from one wallet to another. Anyone may
    /// send the call; it needs no proof and no ticket key, and it shows nothing
    /// new, since which wallet bought how many tickets is public already.
    function refund(uint256 id, address payer) external nonReentrant {
        Round storage r = _rounds[id];
        State s = _state(r);
        if (s != State.Failed) revert WrongState(s);
        uint256 tickets = _boughtBy[id][payer];
        if (tickets == 0) revert NothingToRefund();
        uint256 amount = tickets * r.ticketSize;

        _boughtBy[id][payer] = 0;
        r.spent += uint32(tickets);

        emit Refunded(id, payer, tickets, amount);

        if (r.quote == address(0)) {
            _sendNative(payer, amount);
        } else {
            _sendToken(r.quote, payer, amount);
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
        for (uint8 part; part < r.parts; ++part) {
            if (proof.scope == spendScope(id, part)) return false;
        }
        LeanIMTData storage tree = _trees[id];
        if (proof.merkleTreeRoot != tree._root() || proof.merkleTreeDepth != tree.depth) return false;
        return _verify(proof);
    }

    // ------------------------------------------------------------------ views

    function stateOf(uint256 id) external view returns (State) {
        return _state(_rounds[id]);
    }

    /// The token of a round and who opened it. The SealedOpening module reads
    /// it, with `buying` and `stateOf`, to let one named round make a launch's
    /// first buy and to know when that round has bought.
    function openerOf(uint256 id) external view returns (address token, address creator) {
        Round storage r = _rounds[id];
        return (r.token, r.creator);
    }

    /// Whether a wallet may buy tickets with `buyTickets`: any wallet in a
    /// round open to all, only a named one in a round with a list. A private
    /// invitation names no wallet and is not counted here.
    function isInvited(uint256 id, address wallet) external view returns (bool) {
        Round storage r = _rounds[id];
        return (r.invited == 0 && r.invitations == 0) || _invited[id][wallet];
    }

    /// How many wallets a round has invited by address.
    function invitedCount(uint256 id) external view returns (uint32) {
        return _rounds[id].invited;
    }

    /// The round's private invitations from `start`, at most `count` of them,
    /// in the order they were added. With the empty first leaf in front, these
    /// are the leaves of the invitation tree.
    function invitationsOf(uint256 id, uint256 start, uint256 count) external view returns (uint256[] memory out) {
        return _slice(_invitations[id], start, count);
    }

    /// The invitation tree as a proof must name it now: its root, its depth
    /// and its number of leaves, which is the invitations plus the empty
    /// first leaf. All zero for a round without private invitations.
    function invitationTreeOf(uint256 id) external view returns (uint256 root, uint256 depth, uint256 size) {
        LeanIMTData storage tree = _inviteTrees[id];
        return (tree.size == 0 ? 0 : tree._root(), tree.depth, tree.size);
    }

    /// The wallet that used the invitation with this mark in this round; zero if none has.
    function invitationUsedBy(uint256 id, uint256 nullifier) external view returns (address) {
        return _invitationUsedBy[id][nullifier];
    }

    /// The time from which a part of a round's shares can be claimed; zero
    /// until the buy is made, and for a part the round does not have.
    function partOpensAt(uint256 id, uint8 part) external view returns (uint256) {
        Round storage r = _rounds[id];
        return r.bought && part < r.parts ? _partOpensAt(r, part) : 0;
    }

    /// What one ticket gets with a part: tokens, and what the buy left
    /// unspent. The parts are equal, and the last takes what the division
    /// leaves over, so the parts of a ticket add up to its whole share.
    function partShare(uint256 id, uint8 part) external view returns (uint256 tokens, uint256 back) {
        Round storage r = _rounds[id];
        if (part >= r.parts) return (0, 0);
        return (_partOf(r.tokensPerTicket, part, r.parts), _partOf(r.backPerTicket, part, r.parts));
    }

    /// How many tickets have claimed a part.
    function partSpent(uint256 id, uint8 part) external view returns (uint32) {
        return _partSpent[id][part];
    }

    /// The time from which the first part of a round's shares can be claimed;
    /// zero until the buy is made.
    function claimsOpenAt(uint256 id) external view returns (uint256) {
        Round storage r = _rounds[id];
        return r.bought ? uint256(r.boughtAt) + r.claimDelay : 0;
    }

    /// How many tickets of a round a wallet has bought. Zero again once a
    /// failed round has paid the wallet back.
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
    /// Whether a ticket with this nullifier has been claimed in this round.
    function nullifierUsed(uint256 id, uint256 nullifier) external view returns (bool) {
        return _paidTo[id][nullifier] != address(0);
    }

    /// The address a claimed ticket's share went to; zero if it is unclaimed.
    function paidTo(uint256 id, uint256 nullifier) external view returns (address) {
        return _paidTo[id][nullifier];
    }

    /// The wallet that paid for the ticket at `index` of a round.
    function payerOf(uint256 id, uint256 index) external view returns (address) {
        return _payers[id][index];
    }

    function ticketsOf(uint256 id, uint256 start, uint256 count) external view returns (uint256[] memory out) {
        return _slice(_tickets[id], start, count);
    }

    function _slice(uint256[] storage all, uint256 start, uint256 count) private view returns (uint256[] memory out) {
        uint256 end = start + count;
        if (end > all.length) end = all.length;
        if (start >= end) return new uint256[](0);
        out = new uint256[](end - start);
        for (uint256 i = start; i < end; ++i) {
            out[i - start] = all[i];
        }
    }

    /// The scope under which a part of a ticket is spent. It names the chain,
    /// this contract, the round and the part, so a proof made for one is
    /// useless for another part, another round, another deployment or another
    /// chain, and the marks of two parts of one ticket have nothing in common.
    function spendScope(uint256 id, uint8 part) public view returns (uint256) {
        return uint256(keccak256(abi.encode("shoal.spend", block.chainid, address(this), id, part)));
    }

    /// The scope under which a private invitation is used in a round.
    function invitationScope(uint256 id) public view returns (uint256) {
        return uint256(keccak256(abi.encode("shoal.invitation", block.chainid, address(this), id)));
    }

    /// What the proof of a private invitation must sign: the wallet that pays
    /// and the tickets it buys.
    function invitationMessage(address wallet, uint256[] calldata commitments) public pure returns (uint256) {
        return uint256(keccak256(abi.encode(wallet, commitments)));
    }

    /// What a claim proof must sign. `action` is 1, the claim; a proof made
    /// for any other use cannot be passed off as one.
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

    /// Marks wallets as invited and returns the round's count. A wallet named
    /// twice, or the zero address, is passed over and not counted.
    function _invite(uint256 id, Round storage r, address[] calldata wallets) private returns (uint32 count) {
        uint256 n = wallets.length;
        if (n == 0 || n > MAX_INVITES_PER_CALL) revert BadInviteCount();
        count = r.invited;
        for (uint256 i; i < n; ++i) {
            address w = wallets[i];
            if (w == address(0) || _invited[id][w]) continue;
            _invited[id][w] = true;
            count += 1;
        }
        r.invited = count;
        emit Invited(id, wallets);
    }

    /// The round `id` if it is selling tickets, the caller opened it and it
    /// has a list; refused otherwise.
    function _openListed(uint256 id) private view returns (Round storage r) {
        r = _rounds[id];
        State s = _state(r);
        if (s != State.Open) revert WrongState(s);
        if (msg.sender != r.creator) revert NotTheOpener();
        if (r.invited == 0 && r.invitations == 0) revert NotInviteOnly();
    }

    /// Adds private invitations to the round's tree and returns how many it
    /// was given. The tree refuses zero, values outside the field and repeats.
    function _invitePrivately(uint256 id, Round storage r, uint256[] calldata commitments) private returns (uint256 n) {
        n = commitments.length;
        if (n == 0 || n > MAX_INVITATIONS_PER_CALL || uint256(r.invitations) + n > MAX_TICKETS) {
            revert BadInviteCount();
        }
        LeanIMTData storage tree = _inviteTrees[id];
        // The same fixed first leaf as in the ticket tree, so that one invitation alone still has a tree.
        if (tree.size == 0) tree._insert(EMPTY_LEAF);
        _inviteRoots[id][tree._insertMany(commitments)] = true;
        for (uint256 i; i < n; ++i) {
            _invitations[id].push(commitments[i]);
        }
        r.invitations += uint32(n);
        emit InvitedPrivately(id, commitments);
    }

    function _partOpensAt(Round storage r, uint8 part) private view returns (uint256) {
        return uint256(r.boughtAt) + r.claimDelay + uint256(part) * r.partInterval;
    }

    /// One part of `whole` in `parts` equal parts; the last takes the remainder.
    function _partOf(uint256 whole, uint8 part, uint8 parts) private pure returns (uint256) {
        uint256 each = whole / parts;
        return part + 1 == parts ? whole - each * (parts - 1) : each;
    }

    function _spend(uint256 id, uint8 part, Round storage r, Proof calldata proof, uint256 message, address to)
        private
    {
        if (proof.scope != spendScope(id, part)) revert WrongScope();
        if (proof.message != message) revert WrongMessage();
        LeanIMTData storage tree = _trees[id];
        if (proof.merkleTreeRoot != tree._root()) revert WrongRoot();
        if (proof.merkleTreeDepth != tree.depth) revert WrongDepth();
        if (_paidTo[id][proof.nullifier] != address(0)) revert TicketAlreadySpent();
        // A part is paid once per ticket. The proof's mark already sees to that; this count holds
        // even if it did not, so that a round can never pay out more than it bought.
        uint32 claimed = _partSpent[id][part];
        if (claimed >= r.tickets) revert TicketAlreadySpent();
        if (!_verify(proof)) revert InvalidProof();
        _paidTo[id][proof.nullifier] = to;
        _partSpent[id][part] = claimed + 1;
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
