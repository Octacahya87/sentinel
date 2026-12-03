// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Minimal Uniswap-V2-shaped pair for Sentinel liquidity-check demos.
/// Exposes getReserves/totalSupply/balanceOf exactly as the scanner reads them.
/// LP supply is minted at construction; `burnShareBps` of it goes to the dead
/// address so the scanner's locked-by-burn measurement has a real signal.
contract DemoPair {
    address public token0;
    address public token1;
    uint112 private reserve0;
    uint112 private reserve1;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    constructor(address token0_, address token1_, uint112 r0, uint112 r1, uint256 lpSupply, uint256 burnShareBps) {
        token0 = token0_;
        token1 = token1_;
        reserve0 = r0;
        reserve1 = r1;
        totalSupply = lpSupply;
        uint256 burned = (lpSupply * burnShareBps) / 10_000;
        balanceOf[0x000000000000000000000000000000000000dEaD] = burned;
        balanceOf[msg.sender] = lpSupply - burned;
    }

    function getReserves() external view returns (uint112, uint112, uint32) {
        return (reserve0, reserve1, uint32(block.timestamp));
    }
}
