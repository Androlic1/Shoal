// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {InternalLeanIMT, LeanIMTData} from "@zk-kit/lean-imt.sol/InternalLeanIMT.sol";

/// @title Rosters
/// @notice Lists of members that name no wallet, each kept by one address.
///
/// A roster is a list of invitation codes: the same codes a round on Shoal
/// takes as private invitations. Each is the public part of a key that a
/// person made and sent to the roster's keeper. The list is public and names
/// no wallet. A member takes tickets in a round that carries the roster by
/// proving that they hold the key of one of its codes, without showing which.
///
/// A roster exists so that the list of a launch's first buyers need not be
/// the launcher's own. A token sealed with `SealedOpening` can be bound, at
/// its creation and for good, to one roster here; its opening round must then
/// carry exactly that roster's list, and the launcher cannot add a wallet or
/// a code of their own to it. Who keeps the roster is public before anyone
/// pays.
///
/// A roster only grows. The keeper adds codes and can take none off, and the
/// keeper never changes. There is no owner of this contract, no upgrade and
/// no pause.
contract Rosters {
    using InternalLeanIMT for LeanIMTData;

    /// The most members a roster can have: the most private invitations a round on Shoal can carry.
    uint256 public constant MAX_MEMBERS = 4_095;
    /// The most codes one call may add.
    uint256 public constant MAX_MEMBERS_PER_CALL = 100;
    /// The first leaf of every roster's tree, the same as in Shoal's
    /// invitation trees, so that a round that lists a roster's codes in the
    /// roster's order has the roster's root.
    uint256 public constant EMPTY_LEAF = uint256(keccak256("shoal.empty-leaf")) >> 8;

    uint256 public rosterCount;

    mapping(uint256 => address) private _keeper;
    mapping(uint256 => string) private _name;
    mapping(uint256 => LeanIMTData) private _trees;
    mapping(uint256 => uint256[]) private _members;
    /// Every root a roster has had with at least one member.
    mapping(uint256 => mapping(uint256 => bool)) private _roots;

    event RosterCreated(uint256 indexed id, address indexed keeper, string name);
    /// The codes one call added, in order, so that the whole list can be read from the logs.
    event MembersAdded(uint256 indexed id, uint256[] codes);

    error NoSuchRoster();
    error NotTheKeeper();
    error BadName();
    error BadMemberCount();

    /// Opens a roster kept by the caller. The name is a label and proves nothing.
    function create(string calldata name) external returns (uint256 id) {
        uint256 length = bytes(name).length;
        if (length == 0 || length > 64) revert BadName();
        id = ++rosterCount;
        _keeper[id] = msg.sender;
        _name[id] = name;
        _trees[id]._insert(EMPTY_LEAF);
        emit RosterCreated(id, msg.sender, name);
    }

    /// Adds members. Only the keeper may. The tree refuses zero, values
    /// outside the field and a code that is already on this roster.
    function add(uint256 id, uint256[] calldata codes) external {
        address keeper = _keeper[id];
        if (keeper == address(0)) revert NoSuchRoster();
        if (msg.sender != keeper) revert NotTheKeeper();
        uint256 n = codes.length;
        if (n == 0 || n > MAX_MEMBERS_PER_CALL || _members[id].length + n > MAX_MEMBERS) revert BadMemberCount();
        _roots[id][_trees[id]._insertMany(codes)] = true;
        for (uint256 i; i < n; ++i) {
            _members[id].push(codes[i]);
        }
        emit MembersAdded(id, codes);
    }

    /// Who keeps a roster; zero if there is none with this number.
    function keeperOf(uint256 id) external view returns (address) {
        return _keeper[id];
    }

    function nameOf(uint256 id) external view returns (string memory) {
        return _name[id];
    }

    /// How many members a roster has.
    function sizeOf(uint256 id) external view returns (uint256) {
        return _members[id].length;
    }

    /// The root of a roster's tree now; zero while it has no member.
    function rootOf(uint256 id) external view returns (uint256) {
        return _members[id].length == 0 ? 0 : _trees[id]._root();
    }

    /// Whether a roster has had this root, now or earlier. A round that
    /// copied the roster before it grew still carries a list that was the
    /// roster's, whole, at some moment.
    function wasRootOf(uint256 id, uint256 root) external view returns (bool) {
        return _roots[id][root];
    }

    /// Whether a code is on a roster.
    function isMember(uint256 id, uint256 code) external view returns (bool) {
        return _keeper[id] != address(0) && code != EMPTY_LEAF && _trees[id]._has(code);
    }

    /// A roster's codes from `start`, at most `count` of them, in the order they were added.
    function membersOf(uint256 id, uint256 start, uint256 count) external view returns (uint256[] memory out) {
        uint256[] storage all = _members[id];
        uint256 n = all.length;
        if (start >= n) return out;
        uint256 end = start + count;
        if (end > n) end = n;
        out = new uint256[](end - start);
        for (uint256 i = start; i < end; ++i) {
            out[i - start] = all[i];
        }
    }
}
