// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import {BaseUpgradableOracleWrapper} from "../../contracts/oracles/wrappers/BaseUpgradableOracleWrapper.sol";
import {UpgradableCumulativeRateOracle} from "../../contracts/v1.1/oracles/wrappers/UpgradableCumulativeRateOracle.sol";
import {MockOracle} from "../../contracts/mocks/MockOracle.sol";
import {IOracleMetadata, IRateOracle, ICumulativeRateOracle} from "../../contracts/interfaces/External.sol";
import {VariableDecimalsMockOracle} from "../UpgradableOracleWrappers.t.sol";

/// @notice UpgradableCumulativeRateOracle-specific cases, split out of
///         `test-foundry/UpgradableOracleWrappers.t.sol` when the wrapper moved to v1.1.
///         Shared BaseUpgradableOracleWrapper behaviour stays covered there.
contract UpgradableCumulativeRateOracleWrapperTest is Test {
    address internal owner = address(0xA11CE);

    MockOracle internal mock1;
    UpgradableCumulativeRateOracle internal cumWrapper;

    function setUp() public {
        mock1 = new MockOracle();
        mock1.setValue(0.05e18);
        cumWrapper = new UpgradableCumulativeRateOracle(address(mock1), owner);
    }

    function test_RequiredDownstreamInterface_CumulativeWrapper() public view {
        assertEq(cumWrapper.requiredDownstreamInterface(), type(ICumulativeRateOracle).interfaceId);
    }

    function test_SupportsInterface_CumulativeWrapper() public view {
        assertTrue(cumWrapper.supportsInterface(type(ICumulativeRateOracle).interfaceId));
        assertTrue(cumWrapper.supportsInterface(type(IOracleMetadata).interfaceId));
        assertFalse(cumWrapper.supportsInterface(type(IRateOracle).interfaceId));
    }

    function test_CumulativeWrapper_PassesThroughIndex() public {
        (uint256 ci, bool ok) = cumWrapper.getCumulativeIndex();
        assertTrue(ok);
        assertGt(ci, 0);
    }

    function test_Queue_RevertsSelfReference_CumulativeWrapper() public {
        vm.prank(owner);
        vm.expectRevert(BaseUpgradableOracleWrapper.SameDownstream.selector);
        cumWrapper.queueDownstream(address(cumWrapper));
    }

    function test_Cutoff_StableInvalidWhenDownstreamReverts_CumulativeWrapper() public {
        VariableDecimalsMockOracle bad = new VariableDecimalsMockOracle(18);
        UpgradableCumulativeRateOracle w = new UpgradableCumulativeRateOracle(address(bad), owner);

        vm.prank(owner);
        w.engageEmergencyCutoff();

        bad.setShouldRevert(true);

        (uint256 ci, bool ok) = w.getCumulativeIndex();
        assertEq(ci, 0);
        assertFalse(ok);
    }

    function test_Cutoff_AppliesToAllReadFunctions() public {
        vm.prank(owner);
        cumWrapper.engageEmergencyCutoff();

        (, bool cumOk) = cumWrapper.getCumulativeIndex();
        assertFalse(cumOk);
    }
}
