// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// Stand-ins for OpenFour and Semaphore, for tests of Shoal's own rules.
/// The real ones are used in the fork test and in the end-to-end test.

contract MockToken {
    string public name = "Mock Meme";
    string public symbol = "MEME";
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    /// Part of every transfer that is burnt, in basis points.
    uint256 public taxBps;
    address public immutable minter;

    constructor() {
        minter = msg.sender;
    }

    function setTax(uint256 bps) external {
        taxBps = bps;
    }

    function mint(address to, uint256 amount) external {
        require(msg.sender == minter, "minter");
        totalSupply += amount;
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) private {
        // As strict tokens do: nothing to nobody, and no empty transfers.
        require(to != address(0) && amount != 0, "empty transfer");
        balanceOf[from] -= amount;
        uint256 tax = (amount * taxBps) / 10_000;
        balanceOf[to] += amount - tax;
        totalSupply -= tax;
    }
}

contract MockVault {
    uint8 public phase = 1;

    function setPhase(uint8 p) external {
        phase = p;
    }
}

/// A fixed-price OpenFour: `price` wei per whole token, with a stock that can
/// run out. What the budget cannot buy is sent back, as the real Core does.
contract MockCore {
    address public immutable wrappedNative = address(0xBEEF);
    MockToken public immutable token;
    MockVault public immutable vault;
    uint256 public price = 1e12; // wei per 1e18 token units
    uint256 public stock = type(uint256).max;
    bool public paused;
    bool public exists = true;
    address public quote = address(0xBEEF);
    bool public reenter;
    uint256 public bonus;
    address public victim;
    bytes public reenterData;

    constructor() {
        token = new MockToken();
        vault = new MockVault();
    }

    function setBonus(uint256 b) external payable {
        bonus = b;
    }

    function setPrice(uint256 p) external {
        price = p;
    }

    function setStock(uint256 s) external {
        stock = s;
    }

    function setPaused(bool p) external {
        paused = p;
    }

    function setExists(bool e) external {
        exists = e;
    }

    function setQuote(address q) external {
        quote = q;
    }

    function setReenter(address v, bytes calldata data) external {
        reenter = true;
        victim = v;
        reenterData = data;
    }

    function tokens(address)
        external
        view
        returns (
            uint32,
            address,
            uint256,
            address,
            string memory,
            string memory,
            uint256,
            uint256,
            uint256,
            address quoteAsset,
            address vault_,
            address,
            address,
            address,
            address,
            address,
            uint256,
            bool exists_,
            bool paused_,
            bool
        )
    {
        return (
            1,
            address(0),
            0,
            address(token),
            "",
            "",
            0,
            0,
            0,
            quote,
            address(vault),
            address(0),
            address(0),
            address(0),
            address(0),
            address(0),
            0,
            exists,
            paused,
            false
        );
    }

    function buyByBudget(address, uint256 maxPayAmount, uint256 minAmountOut, uint256, bytes calldata)
        external
        payable
    {
        require(!paused && vault.phase() == 1, "not trading");
        bool native = quote == wrappedNative;
        require(msg.value == (native ? maxPayAmount : 0), "value");
        uint256 out = (maxPayAmount * 1e18) / price;
        if (out > stock) out = stock;
        require(out >= minAmountOut, "slippage");
        uint256 cost = (out * price) / 1e18;
        if (stock != type(uint256).max) stock -= out;
        token.mint(msg.sender, out);
        if (reenter) {
            (bool ok,) = victim.call(reenterData);
            require(!ok, "reentered");
        }
        // A Core that hands the buyer more than the buy cost, as a rebate might.
        if (bonus != 0) {
            (bool gave,) = msg.sender.call{value: bonus}("");
            require(gave, "bonus");
        }
        if (!native) {
            // Priced in another asset: the Core takes what the buy costs from the buyer's allowance.
            require(MockToken(quote).transferFrom(msg.sender, address(this), cost), "pull");
        } else if (maxPayAmount > cost) {
            (bool sent,) = msg.sender.call{value: maxPayAmount - cost}("");
            require(sent, "refund");
        }
    }
}

contract MockRegistry {
    address public openFourCore;

    constructor(address core) {
        openFourCore = core;
    }
}

/// Says yes or no to every proof, whatever it holds.
contract MockVerifier {
    bool public answer = true;

    function setAnswer(bool a) external {
        answer = a;
    }

    function verifyProof(uint256[2] calldata, uint256[2][2] calldata, uint256[2] calldata, uint256[4] calldata, uint256)
        external
        view
        returns (bool)
    {
        return answer;
    }
}

/// A recipient that refuses native coin.
contract Refuser {
    receive() external payable {
        revert("no");
    }
}

/// A recipient that needs millions of gas to be paid.
contract Burner {
    receive() external payable {
        uint256 x;
        for (uint256 i; i < 40_000; ++i) {
            x = uint256(keccak256(abi.encode(x, i)));
        }
    }
}
