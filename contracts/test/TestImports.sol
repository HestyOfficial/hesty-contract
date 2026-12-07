// SPDX-License-Identifier: MIT
pragma solidity 0.8.19;

// Test-only: makes Hardhat compile OpenZeppelin contracts that tests deploy by their
// fully qualified name (e.g. ERC20PresetMinterPauser in test/Unit and test/Integration)
// but that no production contract imports.
import "@openzeppelin/contracts/token/ERC20/presets/ERC20PresetMinterPauser.sol";
