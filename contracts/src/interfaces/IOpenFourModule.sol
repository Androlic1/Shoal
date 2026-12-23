// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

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

    /// A refusal is returned as `allowed = false` with the error in `revertData`; the Core reverts with it.
    function evaluate(OpenFourTypes.TradeContext calldata ctx)
        external
        view
        returns (OpenFourTypes.TradeResult memory result);

    function getInitParams() external view returns (bytes memory);
}

interface IOpenFourModuleSchema {
    function moduleEncodeSchema() external pure returns (ModuleEncodeSchema memory);
}
