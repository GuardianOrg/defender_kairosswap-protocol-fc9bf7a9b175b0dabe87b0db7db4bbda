// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { LibBit } from "solady/src/utils/LibBit.sol";

/// @title TickBitmap
/// @notice One bit per price tick, 256 ticks per word, so the order book finds its next non-empty
///         level without walking empty ones. `base` keys an independent bitmap inside the same
///         mapping (one per book side).
library TickBitmap {
    function set(mapping(uint256 => uint256) storage words, uint256 base, uint16 tick) internal {
        words[base + (tick >> 8)] |= uint256(1) << (tick & 0xff);
    }

    function clear(mapping(uint256 => uint256) storage words, uint256 base, uint16 tick) internal {
        words[base + (tick >> 8)] &= ~(uint256(1) << (tick & 0xff));
    }

    function isSet(mapping(uint256 => uint256) storage words, uint256 base, uint16 tick) internal view returns (bool) {
        return words[base + (tick >> 8)] & (uint256(1) << (tick & 0xff)) != 0;
    }

    /// @notice Lowest set tick in [from, limit].
    function nextAtOrAbove(
        mapping(uint256 => uint256) storage words,
        uint256 base,
        uint256 from,
        uint256 limit
    ) internal view returns (bool found, uint16 tick) {
        if (from > limit) return (false, 0);
        uint256 wordPos = from >> 8;
        uint256 lastWord = limit >> 8;
        uint256 word = words[base + wordPos] & (type(uint256).max << (from & 0xff));
        while (true) {
            if (word != 0) {
                uint256 t = (wordPos << 8) | LibBit.ffs(word);
                if (t > limit) return (false, 0);
                return (true, uint16(t));
            }
            if (wordPos >= lastWord) return (false, 0);
            unchecked {
                ++wordPos;
            }
            word = words[base + wordPos];
        }
    }

    /// @notice Highest set tick in [limit, from].
    function nextAtOrBelow(
        mapping(uint256 => uint256) storage words,
        uint256 base,
        uint256 from,
        uint256 limit
    ) internal view returns (bool found, uint16 tick) {
        if (from < limit) return (false, 0);
        uint256 wordPos = from >> 8;
        uint256 firstWord = limit >> 8;
        uint256 word = words[base + wordPos] & (type(uint256).max >> (255 - (from & 0xff)));
        while (true) {
            if (word != 0) {
                uint256 t = (wordPos << 8) | LibBit.fls(word);
                if (t < limit) return (false, 0);
                return (true, uint16(t));
            }
            if (wordPos <= firstWord) return (false, 0);
            unchecked {
                --wordPos;
            }
            word = words[base + wordPos];
        }
    }
}
