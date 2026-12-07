// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { MorphoBaseRateBlendV1 } from "./MorphoBaseRateBlendV1.sol";
import { ITenorRateOracle, IOracleMetadata, ICompoundedTenorQuote, ISharedRingBaseRate, IPokeable } from "../../../interfaces/External.sol";
import { ERC165 } from "@openzeppelin/contracts/utils/introspection/ERC165.sol";

/// @title RawMorphoBaseRateBlendV1
/// @notice Raw (un-bumped) view over a bound `MorphoBaseRateBlendV1` parent — the blended-
///         market analogue of `RawMorphoBaseRateV1`. It holds no ring, no source and no
///         poke state of its own: every quote reads the parent's blended, IRM-clamped
///         per-tenor CC rate via `blendedCcForTenor(T)` and returns it directly, skipping
///         the exact-exponential per-tenor bump the parent applies. Because both sides read
///         ONE `ccBlend(T)` and the bump is convex (`e^x − 1 ≥ x`), the compounded
///         (fixed-side) quote can never fall below this raw (floating-side) quote.
///
///         Precondition: use as the base-rate oracle for the BUY_FLOATING side of Cumulative
///         markets only. Pair it with its `parent` on the BUY_FIXED side; `createMarket`
///         enforces the shared ring (E615).
///
/// @dev Operational note: only the PARENT is poked (this contract forwards `poke()`); the
///      composite source has its own permissionless poke that re-samples member weights.
contract RawMorphoBaseRateBlendV1 is ERC165, ITenorRateOracle, ICompoundedTenorQuote, ISharedRingBaseRate, IPokeable {
    MorphoBaseRateBlendV1 public immutable parent;

    error ZeroAddress();

    constructor(MorphoBaseRateBlendV1 _parent) {
        if (address(_parent) == address(0)) revert ZeroAddress();
        parent = _parent;
    }

    /// @notice Forwards to the parent — one ring, one poke schedule.
    function poke() external {
        parent.poke();
    }

    function decimals() external view returns (uint8) {
        return parent.decimals();
    }

    function description() external view returns (string memory) {
        return string.concat("Raw (un-bumped) view of ", parent.description());
    }

    function getRateByTenor(uint256 tenorSeconds) external view returns (int256 rate, bool isValid) {
        (uint256 ccWad, bool ok) = parent.blendedCcForTenor(tenorSeconds);
        if (!ok) return (0, false);
        return (int256(ccWad), true);
    }

    function getRates(uint256[] calldata tenorSeconds) external view returns (int256[] memory rates, bool isValid) {
        rates = new int256[](tenorSeconds.length);
        for (uint256 i = 0; i < tenorSeconds.length; i++) {
            (uint256 ccWad, bool ok) = parent.blendedCcForTenor(tenorSeconds[i]);
            if (!ok) return (new int256[](tenorSeconds.length), false);
            rates[i] = int256(ccWad);
        }
        return (rates, true);
    }

    /// @notice The quote is the blended continuously compounded rate without the full-tenor exp bump.
    ///         `false` attests only that the bump is absent, not that the quote is a simple annual rate.
    function isCompoundedTenorQuote() external pure returns (bool) {
        return false;
    }

    /// @notice Ring identity is the parent's ring — proves the fixed/floating pair shares
    ///         one history (E615).
    function baseRateRing() external view returns (address) {
        return address(parent);
    }

    function supportsInterface(bytes4 interfaceId) public view virtual override(ERC165) returns (bool) {
        return interfaceId == type(IOracleMetadata).interfaceId
            || interfaceId == type(ITenorRateOracle).interfaceId
            || interfaceId == type(ICompoundedTenorQuote).interfaceId
            || interfaceId == type(ISharedRingBaseRate).interfaceId
            || interfaceId == type(IPokeable).interfaceId
            || super.supportsInterface(interfaceId);
    }
}
