// SPDX-License-Identifier: MIT
pragma solidity 0.8.19;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/**
    @dev TEST ONLY. 18-decimal EURe stand-in. `moneriumBurn` simulates Monerium burning
         EURe from a linked address when it executes a redeem order.
*/
contract MockEURe is ERC20 {
    constructor() ERC20("Monerium EUR emoney", "EURe") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function moneriumBurn(address from, uint256 amount) external {
        _burn(from, amount);
    }
}
