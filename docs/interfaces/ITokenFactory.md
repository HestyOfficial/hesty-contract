# Solidity API

## ITokenFactory

### adminBuyTokens

```solidity
function adminBuyTokens(uint256 id, address buyer, uint256 amount) external
```

Buy Tokens for users that acquired them off chain through EURO (FIAT)

### distributeRevenue

```solidity
function distributeRevenue(uint256 id, uint256 amount) external
```

Distribute Revenue through holders

### getPropertyInfo

```solidity
function getPropertyInfo(uint256 id) external view returns (address, address)
```

Return property info the token asset address and the revenue address

