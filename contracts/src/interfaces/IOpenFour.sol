// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// The parts of OpenFour that Shoal calls. Signatures are those of the public
/// OpenFour interfaces (four-meme-community/openfour-docs, contracts/interfaces).

interface IOpenFourRegistry {
    function openFourCore() external view returns (address);
}

interface IOpenFourVault {
    /// 0 Created, 1 Trading, 2 MigratePending, 3 Migrated, 4 Terminal, 5 SoldOut.
    function phase() external view returns (uint8);
}

interface IOpenFourCore {
    /// Buys as many tokens as `maxPayAmount` affords and reverts below
    /// `minAmountOut`. For a token quoted in wrapped native, the budget is sent
    /// as `msg.value` and what is not spent comes back to the caller.
    function buyByBudget(
        address token,
        uint256 maxPayAmount,
        uint256 minAmountOut,
        uint256 options,
        bytes calldata proof
    ) external payable;

    function wrappedNative() external view returns (address);

    function tokens(address token_)
        external
        view
        returns (
            uint32 version,
            address creator,
            uint256 presetId,
            address token,
            string memory name,
            string memory symbol,
            uint256 maxSupply,
            uint256 saleAmount,
            uint256 raiseAmount,
            address quoteAsset,
            address vault,
            address curveModule,
            address tradeModule,
            address migrateModule,
            address tokenModule,
            address customData,
            uint256 createBlock,
            bool exists,
            bool paused,
            bool antiSniperEnabled
        );
}
