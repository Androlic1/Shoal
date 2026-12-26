// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// What an OpenFour trade module implements. The types and signatures are
/// those of the public OpenFour sources (four-meme-community/openfour-docs:
/// contracts/libraries/OpenFourTypes.sol, contracts/interfaces/
/// IOpenFourTradeModule.sol, IOpenFourModuleSchema.sol, ITagDescriptor.sol),
/// copied here so that the Core can call the module.

struct ParamDescriptor {
    string name;
    string abiType;
    uint8 decimals;
    bool optional;
    string title;
    string defaultValue;
    string hint;
    string minValue;
    string maxValue;
}

struct ModuleEncodeSchema {
    string kind;
    uint8 version;
    ParamDescriptor[] params;
}

library OpenFourTypes {
    struct FeeTier {
        address recipient;
        uint16 bps;
    }

    struct TradeContext {
        address token;
        address trader;
        uint256 amount;
        bool isBuy;
        uint256 timestamp;
        uint256 blockNumber;
        uint256 remainingForSale;
        uint256 totalRaised;
        uint256 curveQuote;
        bytes proof;
    }

    struct TradeResult {
        bool allowed;
        uint256 minAmount;
        uint256 maxAmount;
        FeeTier[] fees;
        bytes revertData;
    }
}

interface IOpenFourTradeModule {
    function descriptor() external view returns (bytes8 tagId, string memory tag, string memory version);

    function init(address token, address fourCore, bytes calldata params, string calldata moduleVersion) external;

    /// A refusal is returned as `allowed = false` with the error in `revertData`. What the Core then reverts with
    /// depends on the Core and on the call. The official Core on BNB Chain reverts with `revertData` unchanged
    /// for a buy of an exact amount and for a sale, and with `CoreErrBudgetNotExecutable()` for a buy by budget,
    /// which never carries the module's reason. The Core of OpenFour's fork-deploy kit, as set up on the test
    /// network, reverts with `CoreErrTradeRejected()` where the official one passes `revertData` on.
    function evaluate(OpenFourTypes.TradeContext calldata ctx)
        external
        view
        returns (OpenFourTypes.TradeResult memory result);

    function getInitParams() external view returns (bytes memory);
}

interface IOpenFourModuleSchema {
    function moduleEncodeSchema() external pure returns (ModuleEncodeSchema memory);
}
