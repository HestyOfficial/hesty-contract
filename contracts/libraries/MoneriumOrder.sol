// SPDX-License-Identifier: MIT
pragma solidity 0.8.19;

import "@openzeppelin/contracts/utils/Strings.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/**
    @title  Monerium order helpers

    @notice Builds the exact messages Monerium asks a linked address to "sign", so a
            contract wallet can approve them on-chain (EIP-1271, Monerium's on-chain flow
            where the signature submitted to the API is "0x"):

              link:   "I hereby declare that I am the address owner."
              redeem: "Send EUR <AMOUNT> to <IBAN> at <TIMESTAMP>"
                      e.g. "Send EUR 100.00 to EE521234567890121285 at 2024-07-12T12:02Z"

            Reference: https://docs.monerium.com/whitelabel#eip-1271

    @dev    The hash passed by Monerium to `isValidSignature` is assumed to be the EIP-191
            personal-sign hash of the message. CONFIRM WITH MONERIUM before production.
*/
library MoneriumOrder {

    string internal constant LINK_MESSAGE = "I hereby declare that I am the address owner.";

    /// @dev EIP-191 hash of a message (what `personal_sign` / `ethers.hashMessage` produce)
    function messageHash(string memory message) internal pure returns (bytes32) {
        return ECDSA.toEthSignedMessageHash(bytes(message));
    }

    /// @dev "Send EUR <amount> to <iban> at <timestamp>"
    function redeemMessage(uint256 cents, string memory iban, uint256 timestamp) internal pure returns (string memory) {
        return string.concat("Send EUR ", formatCents(cents), " to ", iban, " at ", formatTimestamp(timestamp));
    }

    /// @dev 12345 -> "123.45"
    function formatCents(uint256 cents) internal pure returns (string memory) {
        return string.concat(Strings.toString(cents / 100), ".", _pad2(cents % 100));
    }

    /// @dev Unix timestamp -> RFC3339 to the minute, UTC: "2024-07-12T12:02Z" (seconds dropped)
    function formatTimestamp(uint256 timestamp) internal pure returns (string memory) {
        (uint256 y, uint256 m, uint256 d) = _civilFromDays(timestamp / 1 days);
        uint256 secs = timestamp % 1 days;
        return string.concat(
            Strings.toString(y), "-", _pad2(m), "-", _pad2(d),
            "T", _pad2(secs / 1 hours), ":", _pad2((secs % 1 hours) / 1 minutes), "Z"
        );
    }

    /// @dev IBAN check (ISO 13616): 15-34 chars, 2 letters + 2 digits + [A-Z0-9], no spaces,
    ///      and the mod-97 checksum must hold (catches typos and swapped digits). The
    ///      country-specific length/format is not checked; Monerium validates it on payout.
    function isValidIban(string memory iban) internal pure returns (bool) {
        bytes memory b = bytes(iban);
        uint256 len = b.length;
        if (len < 15 || len > 34) return false;
        for (uint256 i = 0; i < len; i++) {
            bytes1 c = b[i];
            bool upper = c >= "A" && c <= "Z";
            bool digit = c >= "0" && c <= "9";
            if (i < 2 && !upper) return false;
            if (i >= 2 && i < 4 && !digit) return false;
            if (!upper && !digit) return false;
        }
        // Move the first 4 chars to the end, map A..Z to 10..35, and the number must be 1 mod 97
        uint256 r = 0;
        for (uint256 k = 0; k < len; k++) {
            uint8 c = uint8(b[(k + 4) % len]);
            if (c >= 65) r = (r * 100 + (c - 55)) % 97; // letter: two digits
            else         r = (r * 10  + (c - 48)) % 97; // digit
        }
        return r == 1;
    }

    function _pad2(uint256 v) private pure returns (string memory) {
        return v < 10 ? string.concat("0", Strings.toString(v)) : Strings.toString(v);
    }

    /// @dev Days since 1970-01-01 -> (year, month, day). Howard Hinnant's civil_from_days.
    function _civilFromDays(uint256 z) private pure returns (uint256 y, uint256 m, uint256 d) {
        z += 719468;
        uint256 era = z / 146097;
        uint256 doe = z - era * 146097;
        uint256 yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        uint256 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        uint256 mp  = (5 * doy + 2) / 153;
        d = doy - (153 * mp + 2) / 5 + 1;
        m = mp < 10 ? mp + 3 : mp - 9;
        y = yoe + era * 400 + (m <= 2 ? 1 : 0);
    }
}
