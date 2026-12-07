# Solidity API

## MoneriumOrder

### LINK_MESSAGE

```solidity
string LINK_MESSAGE
```

### messageHash

```solidity
function messageHash(string message) internal pure returns (bytes32)
```

_EIP-191 hash of a message (what `personal_sign` / `ethers.hashMessage` produce)_

### redeemMessage

```solidity
function redeemMessage(uint256 cents, string iban, uint256 timestamp) internal pure returns (string)
```

_"Send EUR <amount> to <iban> at <timestamp>"_

### formatCents

```solidity
function formatCents(uint256 cents) internal pure returns (string)
```

_12345 -> "123.45"_

### formatTimestamp

```solidity
function formatTimestamp(uint256 timestamp) internal pure returns (string)
```

_Unix timestamp -> RFC3339 to the minute, UTC: "2024-07-12T12:02Z" (seconds dropped)_

### isValidIban

```solidity
function isValidIban(string iban) internal pure returns (bool)
```

_IBAN check (ISO 13616): 15-34 chars, 2 letters + 2 digits + [A-Z0-9], no spaces,
     and the mod-97 checksum must hold (catches typos and swapped digits). The
     country-specific length/format is not checked; Monerium validates it on payout._

