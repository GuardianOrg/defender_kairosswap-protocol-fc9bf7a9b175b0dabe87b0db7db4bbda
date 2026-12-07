// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import "@pythnetwork/pyth-sdk-solidity/PythStructs.sol";
import { ChainlinkAdapter } from "../contracts/oracles/adapters/ChainlinkAdapter.sol";
import { PythAdapter } from "../contracts/oracles/adapters/PythAdapter.sol";
import { BaseUpgradableOracleWrapper } from "../contracts/oracles/wrappers/BaseUpgradableOracleWrapper.sol";
import { UpgradableRateOracle } from "../contracts/oracles/wrappers/UpgradableRateOracle.sol";
import { IOracleMetadata, IRateOracle } from "../contracts/interfaces/External.sol";

/// @notice Minimal Chainlink aggregator stand-in — only what ChainlinkAdapter reads.
contract Erc165MockAggregator {
    int256 internal _answer;
    uint256 internal _updatedAt;

    function setAnswer(int256 answer, uint256 updatedAt) external {
        _answer = answer;
        _updatedAt = updatedAt;
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function description() external pure returns (string memory) {
        return "Mock Feed";
    }

    function latestRoundData() external view returns (uint80, int256, uint256, uint256, uint80) {
        return (1, _answer, _updatedAt, _updatedAt, 1);
    }
}

/// @notice Minimal Pyth stand-in — only `getPriceNoOlderThan` is exercised by PythAdapter.
contract Erc165MockPyth {
    PythStructs.Price internal _price;

    function setPrice(int64 price, uint64 conf, int32 expo, uint256 publishTime) external {
        _price = PythStructs.Price({ price: price, conf: conf, expo: expo, publishTime: publishTime });
    }

    function getPriceNoOlderThan(bytes32, uint256) external view returns (PythStructs.Price memory) {
        return _price;
    }
}

/// @notice An IRateOracle that does NOT advertise ERC-165 — the shape both first-party
///         adapters had before this suite existed.
contract NonAdvertisingOracle is IRateOracle {
    function getRate() external pure returns (int256, bool) {
        return (0.05e18, true);
    }

    function decimals() external pure returns (uint8) {
        return 18;
    }

    function description() external pure returns (string memory) {
        return "No ERC-165";
    }
}

/// @title First-party adapters must be wrappable
/// @notice `BaseUpgradableOracleWrapper._requireDownstreamInterface` gates its downstream on
///         ERC-165 at construction, queue and activate, probing `IOracleMetadata` and the
///         read interface as two SEPARATE ids — `type(IRateOracle).interfaceId` covers only
///         `getRate()`, because Solidity excludes inherited functions from an interface's id.
///         An adapter that advertises just one of the two compiles, answers `supportsInterface`
///         truthfully for that id, and still cannot be wrapped. These tests pin both ids and
///         the end-to-end wrap, so the emergency cutoff and timelocked repoint stay available
///         on a market's rate slots.
contract AdapterErc165Test is Test {
    uint256 internal constant MAX_AGE = 3600;
    uint256 internal constant NOW = 1_700_000_000;
    int256 internal constant TEN_PCT_FLOOR = -0.1e18;

    bytes32 internal constant PRICE_ID = bytes32(uint256(0xABCD));
    uint256 internal constant ONE_PCT_WAD = 1e16;

    function setUp() public {
        vm.warp(NOW);
    }

    function _chainlinkAdapter() internal returns (ChainlinkAdapter) {
        Erc165MockAggregator feed = new Erc165MockAggregator();
        feed.setAnswer(5e6, block.timestamp); // 0.05 at 8 decimals
        return new ChainlinkAdapter(address(feed), MAX_AGE, address(0), 0, TEN_PCT_FLOOR);
    }

    function _pythAdapter() internal returns (PythAdapter) {
        Erc165MockPyth pyth = new Erc165MockPyth();
        // PythAdapter reads percentage-wad (1e16 = one percentage point), so a price of
        // 5 at expo -8 is the 5% that the Chainlink 0.05-at-18-decimals case also produces.
        pyth.setPrice(500_000_000, 0, -8, block.timestamp);
        return new PythAdapter(address(pyth), PRICE_ID, MAX_AGE, "Pyth Rate Oracle", 0, ONE_PCT_WAD, TEN_PCT_FLOOR);
    }

    // ── Both ids are advertised ───────────────────────────────────────────

    function test_chainlinkAdapter_advertisesBothIds() public {
        ChainlinkAdapter adapter = _chainlinkAdapter();
        assertTrue(adapter.supportsInterface(type(IOracleMetadata).interfaceId), "IOracleMetadata");
        assertTrue(adapter.supportsInterface(type(IRateOracle).interfaceId), "IRateOracle");
    }

    function test_pythAdapter_advertisesBothIds() public {
        PythAdapter adapter = _pythAdapter();
        assertTrue(adapter.supportsInterface(type(IOracleMetadata).interfaceId), "IOracleMetadata");
        assertTrue(adapter.supportsInterface(type(IRateOracle).interfaceId), "IRateOracle");
    }

    // ── End-to-end: the wrapper accepts them and forwards the read ────────

    function test_chainlinkAdapter_wrapsAndForwards() public {
        ChainlinkAdapter adapter = _chainlinkAdapter();
        UpgradableRateOracle wrapper = new UpgradableRateOracle(false, address(adapter), address(this));

        (int256 rate, bool isValid) = wrapper.getRate();
        assertTrue(isValid, "wrapped read invalid");
        assertEq(rate, 0.05e18, "wrapped rate");
    }

    function test_pythAdapter_wrapsAndForwards() public {
        PythAdapter adapter = _pythAdapter();
        UpgradableRateOracle wrapper = new UpgradableRateOracle(false, address(adapter), address(this));

        (int256 rate, bool isValid) = wrapper.getRate();
        assertTrue(isValid, "wrapped read invalid");
        assertEq(rate, 0.05e18, "wrapped rate");
    }

    // ── Negative control: the gate is real ────────────────────────────────

    function test_nonAdvertisingOracle_isRejected() public {
        NonAdvertisingOracle bare = new NonAdvertisingOracle();
        vm.expectRevert(BaseUpgradableOracleWrapper.DownstreamUnhealthy.selector);
        new UpgradableRateOracle(false, address(bare), address(this));
    }
}
