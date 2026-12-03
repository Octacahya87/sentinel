// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal ERC-20 base for Sentinel demo tokens (Sepolia only, no real value).
abstract contract DemoERC20 {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory name_, string memory symbol_, uint256 supply) {
        name = name_;
        symbol = symbol_;
        totalSupply = supply;
        balanceOf[msg.sender] = supply;
        emit Transfer(address(0), msg.sender, supply);
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transfer(address to, uint256 value) external virtual returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external virtual returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= value, "allowance");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - value;
        _transfer(from, to, value);
        return true;
    }

    function _transfer(address from, address to, uint256 value) internal virtual {
        require(balanceOf[from] >= value, "balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}

/// @notice Safe demo token: fixed supply, no owner, no privileged functions. Scanner: PASS.
contract SafeToken is DemoERC20 {
    constructor() DemoERC20("Sentinel Safe Demo", "SAFE", 1_000_000 ether) {}
}

/// @notice Mintable demo token: live owner can mint without cap. Scanner: BLOCK (owner-powers).
contract MintableToken is DemoERC20 {
    address public owner;

    constructor() DemoERC20("Sentinel Mintable Demo", "MINT", 1_000_000 ether) {
        owner = msg.sender;
    }

    function mint(address to, uint256 value) external {
        require(msg.sender == owner, "only owner");
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }
}

/// @notice Honeypot demo token: buys work, sells revert for non-owners and
/// blacklisted addresses cannot transfer at all. Scanner: BLOCK (owner-powers + honeypot).
contract HoneypotToken is DemoERC20 {
    address public owner;
    address public pair;
    mapping(address => bool) public blacklisted;

    constructor() DemoERC20("Sentinel Honeypot Demo", "HONEY", 1_000_000 ether) {
        owner = msg.sender;
    }

    function setPair(address pair_) external {
        require(msg.sender == owner, "only owner");
        pair = pair_;
    }

    function addToBlacklist(address account) external {
        require(msg.sender == owner, "only owner");
        blacklisted[account] = true;
    }

    function _transfer(address from, address to, uint256 value) internal override {
        require(!blacklisted[from], "blacklisted");
        // The trap: anyone except the owner is blocked from selling into the pair.
        require(to != pair || from == owner, "selling disabled");
        super._transfer(from, to, value);
    }
}
