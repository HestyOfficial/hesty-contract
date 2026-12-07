# Solidity API

## HestyAssetIssuance

### tokenFactory

```solidity
address tokenFactory
```

### constructor

```solidity
constructor(address tokenFactory_) public
```

### createPropertyToken

```solidity
function createPropertyToken(uint256 amount, address revenueToken, string name, string symbol, address admin, address owner) external returns (address)
```

_Issues a new property token
        @dev    It emits a `CreateProperty` event._

