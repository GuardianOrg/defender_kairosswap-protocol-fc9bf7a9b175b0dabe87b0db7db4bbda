// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import {ERC165} from "@openzeppelin/contracts/utils/introspection/ERC165.sol";
import {BaseUpgradableOracleWrapper} from "../../contracts/oracles/wrappers/BaseUpgradableOracleWrapper.sol";
import {UpgradableCumulativeRateOracle} from "../../contracts/v1.1/oracles/wrappers/UpgradableCumulativeRateOracle.sol";
import {IOracleMetadata, ICumulativeRateOracle} from "../../contracts/interfaces/External.sol";

/// @notice Cumulative oracle whose metadata can be toggled to revert while its rate reads keep
///         working — models a downstream that becomes metadata-unreadable after deployment.
contract BuggyMetadataCumulativeOracle is ERC165, ICumulativeRateOracle {
    bool public metadataBroken;
    uint8 private immutable _dec;

    constructor(uint8 dec_) {
        _dec = dec_;
    }

    function setMetadataBroken(bool b) external {
        metadataBroken = b;
    }

    function decimals() external view override returns (uint8) {
        require(!metadataBroken, "metadata unavailable");
        return _dec;
    }

    function description() external view override returns (string memory) {
        require(!metadataBroken, "metadata unavailable");
        return "BuggyMetadataCumulativeOracle";
    }

    function getCumulativeIndex() external pure override returns (uint256, bool) {
        return (1e27, true); // reads keep working even when metadata is broken
    }

    function supportsInterface(bytes4 interfaceId) public view virtual override(ERC165) returns (bool) {
        return interfaceId == type(IOracleMetadata).interfaceId
            || interfaceId == type(ICumulativeRateOracle).interfaceId
            || super.supportsInterface(interfaceId);
    }
}

/// @notice Healthy cumulative oracle that reports a different decimals value — used to prove a
///         mismatched-decimals candidate is rejected even during recovery.
contract MismatchedDecimalsCumulativeOracle is ERC165, ICumulativeRateOracle {
    uint8 private immutable _dec;

    constructor(uint8 dec_) {
        _dec = dec_;
    }

    function decimals() external view override returns (uint8) {
        return _dec;
    }

    function description() external pure override returns (string memory) {
        return "MismatchedDecimalsCumulativeOracle";
    }

    function getCumulativeIndex() external pure override returns (uint256, bool) {
        return (1e27, true);
    }

    function supportsInterface(bytes4 interfaceId) public view virtual override(ERC165) returns (bool) {
        return interfaceId == type(IOracleMetadata).interfaceId
            || interfaceId == type(ICumulativeRateOracle).interfaceId
            || super.supportsInterface(interfaceId);
    }
}

/// @notice L-04: a metadata-broken active downstream must not be able to brick wrapper recovery.
///         The wrapper caches `decimals()` at construction and compares replacement candidates
///         against the cache (not a live call to the current downstream), so governance can queue
///         and activate a healthy replacement even after the current downstream's metadata breaks.
///         The decimals-consistency invariant is preserved: a candidate whose decimals differ from
///         the cached original is still rejected.
contract UpgradableOracleWrapperMetadataRecoveryL04Test is Test {
    BuggyMetadataCumulativeOracle internal current;
    UpgradableCumulativeRateOracle internal wrapper;

    uint8 internal constant DEC = 18;

    function setUp() public {
        current = new BuggyMetadataCumulativeOracle(DEC);
        // The test contract is the owner, so it can drive queue/activate directly.
        wrapper = new UpgradableCumulativeRateOracle(address(current), address(this));
    }

    /// @notice The fix: governance can queue and activate a healthy replacement even after the
    ///         active downstream's metadata starts reverting.
    function test_Recovery_QueueAndActivateWhenCurrentDownstreamMetadataBroken() public {
        assertEq(wrapper.cachedDownstreamDecimals(), DEC, "decimals cached at construction");

        // The active downstream's metadata starts reverting.
        current.setMetadataBroken(true);

        // A healthy replacement with matching decimals.
        BuggyMetadataCumulativeOracle replacement = new BuggyMetadataCumulativeOracle(DEC);

        // Before the fix both of these reverted with "metadata unavailable" because they
        // live-called the broken current downstream's decimals(). With the cache they succeed.
        wrapper.queueDownstream(address(replacement));
        vm.warp(block.timestamp + wrapper.DOWNSTREAM_TIMELOCK());
        wrapper.activateDownstream();

        assertEq(wrapper.downstream(), address(replacement), "healthy replacement activated");
        assertEq(wrapper.decimals(), DEC, "decimals() still readable (returns cache)");
    }

    /// @notice The decimals-consistency invariant still holds during recovery: a candidate whose
    ///         decimals differ from the cached original is rejected, even with the current
    ///         downstream's metadata unreadable.
    function test_DecimalsMismatchRejectedEvenWhenCurrentBroken() public {
        current.setMetadataBroken(true);

        MismatchedDecimalsCumulativeOracle mismatched = new MismatchedDecimalsCumulativeOracle(6);
        vm.expectRevert(
            abi.encodeWithSelector(BaseUpgradableOracleWrapper.DecimalsMismatch.selector, DEC, uint8(6))
        );
        wrapper.queueDownstream(address(mismatched));
    }

    /// @notice External `decimals()` reads return the cached value rather than reverting once the
    ///         current downstream's metadata breaks — SwapCore WAD normalization stays alive.
    function test_Decimals_ReturnsCacheNotLive() public {
        current.setMetadataBroken(true);
        assertEq(wrapper.decimals(), DEC, "decimals() returns cache, does not revert");
    }
}
