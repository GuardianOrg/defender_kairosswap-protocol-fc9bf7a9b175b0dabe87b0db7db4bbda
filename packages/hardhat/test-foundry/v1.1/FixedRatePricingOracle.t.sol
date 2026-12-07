// SPDX-License-Identifier: MIT
pragma solidity 0.8.34;

import "forge-std/Test.sol";
import "../../contracts/v1.1/oracles/lambda/FixedRatePricingOracle.sol";
import "../../contracts/oracles/BaseTimelockedOracle.sol";

contract FixedRatePricingOracleTest is Test {
    using stdStorage for StdStorage;

    // Re-declare events for Solidity <0.8.21 compatibility
    event ForecastUpdated(
        uint256 indexed tenorSeconds,
        int256 baseRate,
        int256 ciLower,
        int256 ciUpper,
        uint256 stdDev
    );
    event SignerAdded(address indexed signer);
    event SignerRemoved(address indexed signer);
    event RequiredSignaturesUpdated(uint256 oldValue, uint256 newValue);
    event SignerChangeQueued(address indexed signer, bool isAddition, uint256 activationTime);
    event SignerChangeCancelled(address indexed signer, bool isAddition);
    event ThresholdChangeQueued(uint256 newThreshold, uint256 activationTime);
    event ThresholdChangeCancelled(uint256 cancelledThreshold);
    event MaxAgeChangeQueued(uint256 newMaxAgeSec, uint256 activationTime);
    event MaxAgeChangeActivated(uint256 oldMaxAgeSec, uint256 newMaxAgeSec);
    event MaxAgeChangeCancelled(uint256 cancelledMaxAgeSec);
    event MaxRateChangeChangeQueued(uint256 newMaxRateChangeWad, uint256 activationTime);
    event MaxRateChangeChangeActivated(uint256 oldMaxRateChangeWad, uint256 newMaxRateChangeWad);
    event MaxRateChangeChangeCancelled(uint256 cancelledMaxRateChangeWad);
    event RateBoundsChangeQueued(int256 newMinRateBoundWad, int256 newMaxRateBoundWad, uint256 activationTime);
    event RateBoundsChangeActivated(int256 oldMinRateBoundWad, int256 oldMaxRateBoundWad, int256 newMinRateBoundWad, int256 newMaxRateBoundWad, bool forced);
    event StoredRatesReset();
    event RateBoundsChangeCancelled(int256 cancelledMinRateBoundWad, int256 cancelledMaxRateBoundWad);
    event MinUpdateIntervalChangeQueued(uint256 newMinUpdateIntervalSec, uint256 activationTime);
    event MinUpdateIntervalChangeActivated(uint256 oldMinUpdateIntervalSec, uint256 newMinUpdateIntervalSec);
    event MinUpdateIntervalChangeCancelled(uint256 cancelledMinUpdateIntervalSec);
    event TenorBucketsUpdated(uint256[] newBuckets);
    event TenorBucketsChangeQueued(uint256[] newTenorBuckets, uint256 activationTime);
    event TenorBucketsChangeCancelled();

    FixedRatePricingOracle public oracle;

    address public owner = address(this);
    address public nonOwner = address(0x1);

    // Signer private keys (deterministic for testing)
    uint256 constant SIGNER1_PK = 0xA11CE;
    uint256 constant SIGNER2_PK = 0xB0B;
    uint256 constant SIGNER3_PK = 0xCAFE;
    uint256 constant UNAUTHORIZED_PK = 0xDEAD;

    // Signer addresses (derived in setUp)
    address signer1;
    address signer2;
    address signer3;
    address unauthorizedSigner;

    // Default config
    uint256 constant MAX_AGE_SEC = 86400; // 1 day
    uint256 constant MAX_RATE_CHANGE = 0.02e18; // 2%
    int256 constant MAX_RATE_BOUND = 0.50e18; // 50%
    int256 constant MIN_RATE_BOUND = 0; // 0%
    int256 constant ABSOLUTE_MAX_RATE = 2e18; // 200%
    int256 constant ABSOLUTE_MIN_RATE = -1e18; // -100%
    uint256 constant MIN_UPDATE_INTERVAL = 1; // 1 second — satisfies > 0 without interfering with tests

    // Standard tenor buckets
    uint256 constant TENOR_7D = 7 days;
    uint256 constant TENOR_14D = 14 days;
    uint256 constant TENOR_30D = 30 days;
    uint256 constant TENOR_60D = 60 days;
    uint256 constant TENOR_90D = 90 days;
    uint256 constant TENOR_180D = 180 days;
    uint256 constant TENOR_365D = 365 days;

    // Default rate for filling non-target tenors in helpers
    int256 constant DEFAULT_RATE = 0.05e18;

    // Default deadline (1 hour from now)
    uint256 constant DEADLINE_OFFSET = 1 hours;

    function setUp() public {
        // Derive signer addresses from private keys
        signer1 = vm.addr(SIGNER1_PK);
        signer2 = vm.addr(SIGNER2_PK);
        signer3 = vm.addr(SIGNER3_PK);
        unauthorizedSigner = vm.addr(UNAUTHORIZED_PK);

        // Deploy with signer1 as the sole authorized signer
        address[] memory signers = new address[](1);
        signers[0] = signer1;

        oracle = new FixedRatePricingOracle(
            "Aave USDC Fixed Rate Forecast",
            MAX_AGE_SEC,
            MAX_RATE_CHANGE,
            MAX_RATE_BOUND,
            MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE,
            ABSOLUTE_MIN_RATE,
            MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(),
            signers,
            1,
            true
        );
    }

    // ============ EIP-712 Signing Helpers ============

    /// @dev Computes the EIP-712 struct hash for a forecast update
    function _computeStructHash(
        uint256[] memory tenors,
        int256[] memory rates,
        int256[] memory lowers,
        int256[] memory uppers,
        uint256[] memory devs,
        uint256 nonce,
        uint256 deadline,
        uint256 observedAt
    ) internal view returns (bytes32) {
        // H-02: digest binds `observedAt`, not the nonce. `nonce` param retained so
        // the many callers compile unchanged; it is intentionally not encoded here.
        nonce; // silence unused-parameter warning
        return keccak256(abi.encode(
            oracle.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
    }

    /// @dev Computes the full EIP-712 digest
    function _computeDigest(
        uint256[] memory tenors,
        int256[] memory rates,
        int256[] memory lowers,
        int256[] memory uppers,
        uint256[] memory devs,
        uint256 nonce,
        uint256 deadline,
        uint256 observedAt
    ) internal view returns (bytes32) {
        bytes32 structHash = _computeStructHash(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);
        return keccak256(abi.encodePacked(
            "\x19\x01",
            oracle.domainSeparator(),
            structHash
        ));
    }

    /// @dev Signs a forecast update digest with a single private key
    function _signDigest(bytes32 digest, uint256 pk) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev Signs forecast data with signer1 and posts. Convenience for existing tests.
    function _signAndPost(
        uint256[] memory tenors,
        int256[] memory rates,
        int256[] memory lowers,
        int256[] memory uppers,
        uint256[] memory devs
    ) internal {
        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);

        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    // ============ Curve Building Helpers ============

    /// @dev Builds a default full curve (all 7 tenors at DEFAULT_RATE) for manual overrides
    function _buildDefaultCurve() internal pure returns (
        uint256[] memory tenors,
        int256[] memory rates,
        int256[] memory lowers,
        int256[] memory uppers,
        uint256[] memory devs
    ) {
        tenors = new uint256[](7);
        rates = new int256[](7);
        lowers = new int256[](7);
        uppers = new int256[](7);
        devs = new uint256[](7);

        tenors[0] = TENOR_7D;
        tenors[1] = TENOR_14D;
        tenors[2] = TENOR_30D;
        tenors[3] = TENOR_60D;
        tenors[4] = TENOR_90D;
        tenors[5] = TENOR_180D;
        tenors[6] = TENOR_365D;

        for (uint256 i = 0; i < 7; i++) {
            rates[i] = DEFAULT_RATE;
            lowers[i] = DEFAULT_RATE - 0.005e18;
            uppers[i] = DEFAULT_RATE + 0.005e18;
            devs[i] = 0.003e18;
        }
    }

    /// @dev Posts a full curve with one tenor overridden to a specific rate
    function _postSingleForecast(uint256 tenor, int256 rate) internal {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        for (uint256 i = 0; i < 7; i++) {
            if (tenors[i] == tenor) {
                rates[i] = rate;
                lowers[i] = rate - 0.005e18;
                uppers[i] = rate + 0.005e18;
            }
        }

        _signAndPost(tenors, rates, lowers, uppers, devs);
    }

    /// @dev Posts a full curve with two tenors overridden to specific rates
    function _postTwoForecasts(uint256 tenorA, int256 rateA, uint256 tenorB, int256 rateB) internal {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        for (uint256 i = 0; i < 7; i++) {
            if (tenors[i] == tenorA) {
                rates[i] = rateA;
                lowers[i] = rateA - 0.005e18;
                uppers[i] = rateA + 0.005e18;
            } else if (tenors[i] == tenorB) {
                rates[i] = rateB;
                lowers[i] = rateB - 0.005e18;
                uppers[i] = rateB + 0.005e18;
            }
        }

        _signAndPost(tenors, rates, lowers, uppers, devs);
    }

    function _postAllForecasts(int256 baseRate) internal {
        uint256[] memory tenors = new uint256[](7);
        int256[] memory rates = new int256[](7);
        int256[] memory lowers = new int256[](7);
        int256[] memory uppers = new int256[](7);
        uint256[] memory devs = new uint256[](7);

        tenors[0] = TENOR_7D;
        tenors[1] = TENOR_14D;
        tenors[2] = TENOR_30D;
        tenors[3] = TENOR_60D;
        tenors[4] = TENOR_90D;
        tenors[5] = TENOR_180D;
        tenors[6] = TENOR_365D;

        for (uint256 i = 0; i < 7; i++) {
            // Upward-sloping term structure: base + 0.5% per step
            rates[i] = baseRate + int256(i) * 0.005e18;
            lowers[i] = rates[i] - 0.005e18;
            uppers[i] = rates[i] + 0.005e18;
            devs[i] = 0.003e18;
        }

        _signAndPost(tenors, rates, lowers, uppers, devs);
    }

    /// @dev Returns the standard 7-tenor bucket array for constructor calls
    function _defaultTenorBuckets() internal pure returns (uint256[] memory) {
        uint256[] memory buckets = new uint256[](7);
        buckets[0] = TENOR_7D;
        buckets[1] = TENOR_14D;
        buckets[2] = TENOR_30D;
        buckets[3] = TENOR_60D;
        buckets[4] = TENOR_90D;
        buckets[5] = TENOR_180D;
        buckets[6] = TENOR_365D;
        return buckets;
    }

    /// @dev Returns a single-element tenor bucket array
    function _singleTenorBucket(uint256 tenor) internal pure returns (uint256[] memory) {
        uint256[] memory buckets = new uint256[](1);
        buckets[0] = tenor;
        return buckets;
    }

    // ============ Constructor Tests ============

    function test_Constructor() public view {
        assertEq(oracle.description(), "Aave USDC Fixed Rate Forecast");
        assertEq(oracle.maxAgeSec(), MAX_AGE_SEC);
        assertEq(oracle.maxRateChangeWad(), MAX_RATE_CHANGE);
        assertEq(oracle.maxRateBoundWad(), MAX_RATE_BOUND);
        assertEq(oracle.minRateBoundWad(), MIN_RATE_BOUND);
        assertEq(oracle.ABSOLUTE_MAX_RATE(), ABSOLUTE_MAX_RATE);
        assertEq(oracle.ABSOLUTE_MIN_RATE(), ABSOLUTE_MIN_RATE);
        assertEq(oracle.minUpdateIntervalSec(), MIN_UPDATE_INTERVAL);
        assertEq(oracle.decimals(), 18);
        assertEq(oracle.tenorBucketCount(), 7);
        assertEq(oracle.requiredSignatures(), 1);
        assertEq(oracle.signerCount(), 1);
        assertTrue(oracle.isSigner(signer1));
        assertEq(oracle.forecastNonce(), 0);
    }

    function test_Constructor_RevertsIfMaxAgeZero() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        vm.expectRevert(BaseTimelockedOracle.InvalidMaxAge.selector);
        new FixedRatePricingOracle(
            "test", 0, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 1, true
        );
    }

    function test_Constructor_RevertsIfBoundsInvalid() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        vm.expectRevert(BaseTimelockedOracle.InvalidBounds.selector);
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            0, 0.50e18,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 1, true
        );
    }

    function test_Constructor_RevertsIfMinUpdateIntervalExceedsMaxAge() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        vm.expectRevert(BaseTimelockedOracle.InvalidMinUpdateInterval.selector);
        new FixedRatePricingOracle(
            "test", 3600, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, 7200,
            _defaultTenorBuckets(), signers, 1, true
        );
    }

    function test_Constructor_AllowsMinUpdateIntervalEqualToMaxAge() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        FixedRatePricingOracle o = new FixedRatePricingOracle(
            "test", 3600, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, 3600,
            _defaultTenorBuckets(), signers, 1, true
        );
        assertEq(o.minUpdateIntervalSec(), 3600);
        assertEq(o.maxAgeSec(), 3600);
    }

    function test_Constructor_RevertsIfNoSigners() public {
        address[] memory signers = new address[](0);
        vm.expectRevert(BaseTimelockedOracle.NoSignersProvided.selector);
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 1, true
        );
    }

    function test_Constructor_RevertsIfRequiredSigsZero() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        vm.expectRevert(
            BaseTimelockedOracle.InvalidRequiredSignatures.selector
        );
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 0, true
        );
    }

    function test_Constructor_RevertsIfRequiredSigsExceedsSignerCount() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        vm.expectRevert(
            BaseTimelockedOracle.InvalidRequiredSignatures.selector
        );
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 2, true
        );
    }

    function test_Constructor_RevertsIfZeroAddressSigner() public {
        address[] memory signers = new address[](1);
        signers[0] = address(0);
        vm.expectRevert(
            BaseTimelockedOracle.InvalidSignerAddress.selector
        );
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 1, true
        );
    }

    function test_Constructor_MultipleSigners() public {
        address[] memory signers = new address[](3);
        signers[0] = signer1;
        signers[1] = signer2;
        signers[2] = signer3;

        FixedRatePricingOracle multiOracle = new FixedRatePricingOracle(
            "multi", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 2, true
        );

        assertEq(multiOracle.signerCount(), 3);
        assertEq(multiOracle.requiredSignatures(), 2);
        assertTrue(multiOracle.isSigner(signer1));
        assertTrue(multiOracle.isSigner(signer2));
        assertTrue(multiOracle.isSigner(signer3));
    }

    // ============ Signature Verification Tests ============

    function test_PostForecasts_SucceedsWithValidSignature() public {
        _postSingleForecast(TENOR_90D, 0.05e18);

        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertEq(rate, 0.05e18);
        assertTrue(isValid);
        assertEq(oracle.forecastNonce(), 1);
    }

    function test_PostForecasts_RevertsWithUnauthorizedSigner() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);

        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, UNAUTHORIZED_PK);

        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.UnauthorizedSigner.selector, unauthorizedSigner)
        );
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_RevertsWithExpiredDeadline() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        uint256 deadline = block.timestamp - 1; // already expired
        uint256 observedAt = block.timestamp;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);

        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(BaseTimelockedOracle.DeadlineExpired.selector);
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_RevertsOnDeadlineTooFar() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        uint256 deadline = block.timestamp + oracle.MAX_DEADLINE_WINDOW_SEC() + 1;
        uint256 observedAt = block.timestamp;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);

        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(abi.encodeWithSelector(
            BaseTimelockedOracle.DeadlineTooFar.selector,
            deadline,
            block.timestamp + oracle.MAX_DEADLINE_WINDOW_SEC()
        ));
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_RevertsWithInsufficientSignatures() public {
        // Deploy oracle requiring 2 signatures
        address[] memory signers = new address[](2);
        signers[0] = signer1;
        signers[1] = signer2;
        FixedRatePricingOracle multiOracle = new FixedRatePricingOracle(
            "multi", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _singleTenorBucket(TENOR_90D), signers, 2, true
        );

        uint256[] memory tenors = new uint256[](1);
        int256[] memory rates = new int256[](1);
        int256[] memory lowers = new int256[](1);
        int256[] memory uppers = new int256[](1);
        uint256[] memory devs = new uint256[](1);
        tenors[0] = TENOR_90D;
        rates[0] = 0.05e18;
        lowers[0] = 0.045e18;
        uppers[0] = 0.055e18;
        devs[0] = 0.003e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 structHash = keccak256(abi.encode(
            multiOracle.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        bytes32 digest = keccak256(abi.encodePacked(
            "\x19\x01", multiOracle.domainSeparator(), structHash
        ));

        // Only provide 1 signature when 2 required
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(
                BaseTimelockedOracle.InsufficientSignatures.selector, 1, 2
            )
        );
        multiOracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_RevertsOnReplay() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);

        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        // First call succeeds
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
        assertEq(oracle.forecastNonce(), 1);

        // Replay with same signatures reverts — nonce is now 1, signature was for nonce 0,
        // so ecrecover produces a different (unauthorized) address
        vm.expectRevert();
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_RevertsOnDuplicateSigner() public {
        // Deploy with 2 signers, require 2
        address[] memory signers = new address[](2);
        signers[0] = signer1;
        signers[1] = signer2;
        FixedRatePricingOracle multiOracle = new FixedRatePricingOracle(
            "multi", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _singleTenorBucket(TENOR_90D), signers, 2, true
        );

        uint256[] memory tenors = new uint256[](1);
        int256[] memory rates = new int256[](1);
        int256[] memory lowers = new int256[](1);
        int256[] memory uppers = new int256[](1);
        uint256[] memory devs = new uint256[](1);
        tenors[0] = TENOR_90D;
        rates[0] = 0.05e18;
        lowers[0] = 0.045e18;
        uppers[0] = 0.055e18;
        devs[0] = 0.003e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 structHash = keccak256(abi.encode(
            multiOracle.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        bytes32 digest = keccak256(abi.encodePacked(
            "\x19\x01", multiOracle.domainSeparator(), structHash
        ));

        // Submit signer1's signature twice
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = _signDigest(digest, SIGNER1_PK);
        sigs[1] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(
                BaseTimelockedOracle.DuplicateOrUnsortedSigner.selector,
                signer1
            )
        );
        multiOracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_MultiSig2of3() public {
        // Deploy with 3 signers, require 2
        address[] memory signers = new address[](3);
        signers[0] = signer1;
        signers[1] = signer2;
        signers[2] = signer3;
        FixedRatePricingOracle multiOracle = new FixedRatePricingOracle(
            "multi", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _singleTenorBucket(TENOR_90D), signers, 2, true
        );

        uint256[] memory tenors = new uint256[](1);
        int256[] memory rates = new int256[](1);
        int256[] memory lowers = new int256[](1);
        int256[] memory uppers = new int256[](1);
        uint256[] memory devs = new uint256[](1);
        tenors[0] = TENOR_90D;
        rates[0] = 0.05e18;
        lowers[0] = 0.045e18;
        uppers[0] = 0.055e18;
        devs[0] = 0.003e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 structHash = keccak256(abi.encode(
            multiOracle.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        bytes32 digest = keccak256(abi.encodePacked(
            "\x19\x01", multiOracle.domainSeparator(), structHash
        ));

        // Sign with signer1 and signer2, sorted by address ascending
        bytes memory sig1 = _signDigest(digest, SIGNER1_PK);
        bytes memory sig2 = _signDigest(digest, SIGNER2_PK);

        bytes[] memory sigs = new bytes[](2);
        // Must be sorted by recovered address ascending
        if (signer1 < signer2) {
            sigs[0] = sig1;
            sigs[1] = sig2;
        } else {
            sigs[0] = sig2;
            sigs[1] = sig1;
        }

        multiOracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);

        FixedRatePricingOracle.Forecast memory f = multiOracle.getForecast(TENOR_90D);
        assertEq(f.baseRate, 0.05e18);
        assertEq(multiOracle.forecastNonce(), 1);
    }

    function test_PostForecasts_AnyoneCanSubmitTx() public {
        // The caller (msg.sender) does NOT need to be a signer or owner
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);

        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        // Submit from a random non-owner, non-signer address
        vm.prank(address(0xBEEF));
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);

        assertEq(oracle.forecastNonce(), 1);
    }

    function test_PostForecasts_NonceIncrements() public {
        assertEq(oracle.forecastNonce(), 0);
        _postSingleForecast(TENOR_90D, 0.05e18);
        assertEq(oracle.forecastNonce(), 1);
        vm.warp(block.timestamp + MIN_UPDATE_INTERVAL);
        _postSingleForecast(TENOR_90D, 0.06e18);
        assertEq(oracle.forecastNonce(), 2);
    }

    // ============ Observation Timestamp (L-11) ============

    /// @dev Signs a default curve attesting `observedAt` and posts it.
    function _signAndPostObservedAt(uint256 observedAt) internal {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);

        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    /// @dev Builds + signs a default curve at `observedAt`; returns args so the
    ///      caller can place `vm.expectRevert` immediately before `postForecasts`.
    function _prepareObservedAtPost(uint256 observedAt)
        internal
        returns (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs,
            uint256 deadline,
            bytes[] memory sigs
        )
    {
        (tenors, rates, lowers, uppers, devs) = _buildDefaultCurve();
        deadline = block.timestamp + DEADLINE_OFFSET;
        bytes32 digest = _computeDigest(
            tenors, rates, lowers, uppers, devs, oracle.forecastNonce(), deadline, observedAt
        );
        sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);
    }

    function test_PostForecasts_RevertsWithObservedAtInFuture() public {
        vm.warp(block.timestamp + 30 days);
        uint256 future = block.timestamp + 1;
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs,
            uint256 deadline,
            bytes[] memory sigs
        ) = _prepareObservedAtPost(future);

        vm.expectRevert(abi.encodeWithSelector(BaseTimelockedOracle.ObservedAtInFuture.selector, future));
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, future, deadline, sigs);
    }

    function test_PostForecasts_RevertsWithObservedAtTooStale() public {
        vm.warp(block.timestamp + 30 days);
        uint256 stale = block.timestamp - (MAX_AGE_SEC + 1);
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs,
            uint256 deadline,
            bytes[] memory sigs
        ) = _prepareObservedAtPost(stale);

        vm.expectRevert(abi.encodeWithSelector(BaseTimelockedOracle.ObservedAtTooStale.selector, stale));
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, stale, deadline, sigs);
    }

    function test_PostForecasts_StoresObservedAtAsDataTimestamp() public {
        vm.warp(block.timestamp + 30 days);
        // Observed 20h ago — inside the 24h maxAge window, so the post lands.
        uint256 observedAt = block.timestamp - 20 hours;
        _signAndPostObservedAt(observedAt);

        FixedRatePricingOracle.Forecast memory f = oracle.getForecast(TENOR_90D);
        assertEq(f.updatedAt, observedAt);

        // Fresh now: 20h old < 24h maxAge.
        (, bool validBefore) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(validBefore);

        // 5h later the data is 25h old by observation time — stale — even though the
        // relay block is only 5h old. A relay-stamped timestamp would still read fresh.
        vm.warp(block.timestamp + 5 hours);
        (, bool validAfter) = oracle.getRateByTenor(TENOR_90D);
        assertFalse(validAfter);
    }

    // ============ Access Control Tests (Admin Functions) ============

    function test_SetTenorBuckets_RevertsForNonOwner() public {
        uint256[] memory tenors = new uint256[](1);
        tenors[0] = TENOR_90D;

        vm.prank(nonOwner);
        vm.expectRevert();
        oracle.setTenorBuckets(tenors);
    }

    function test_QueueMaxAgeChange_RevertsForNonOwner() public {
        vm.prank(nonOwner);
        vm.expectRevert();
        oracle.queueMaxAgeChange(3600);
    }

    function test_QueueMaxRateChangeChange_RevertsForNonOwner() public {
        vm.prank(nonOwner);
        vm.expectRevert();
        oracle.queueMaxRateChangeChange(0.01e18);
    }

    function test_QueueRateBoundsChange_RevertsForNonOwner() public {
        vm.prank(nonOwner);
        vm.expectRevert();
        oracle.queueRateBoundsChange(0, 1e18);
    }

    function test_QueueMinUpdateIntervalChange_RevertsForNonOwner() public {
        vm.prank(nonOwner);
        vm.expectRevert();
        oracle.queueMinUpdateIntervalChange(3600);
    }

    // ============ Circuit Breaker: Absolute Bounds ============

    function test_PostForecasts_RevertsIfRateExceedsUpperBound() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        // Override TENOR_90D (index 4) with rate exceeding upper bound
        rates[4] = 0.60e18; // 60%, exceeds max bound of 50%
        lowers[4] = 0.55e18;
        uppers[4] = 0.65e18;
        devs[4] = 0.03e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.RateExceedsBounds.selector, TENOR_90D, 0.60e18)
        );
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_RevertsIfRateBelowLowerBound() public {
        // Set bounds that allow negative rates via timelocked flow
        oracle.queueRateBoundsChange(-0.01e18, 0.50e18);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateRateBoundsChange();

        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        // Override TENOR_90D (index 4) with rate below lower bound
        rates[4] = -0.02e18; // -2%, below min bound of -1%
        lowers[4] = -0.03e18;
        uppers[4] = -0.01e18;
        devs[4] = 0.005e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.RateExceedsBounds.selector, TENOR_90D, -0.02e18)
        );
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    // ============ Circuit Breaker: Max Rate Change ============

    function test_PostForecasts_RevertsIfRateChangeTooLarge() public {
        // First post at 5%
        _postSingleForecast(TENOR_90D, 0.05e18);
        vm.warp(block.timestamp + MIN_UPDATE_INTERVAL);

        // Second post at 10% (5% jump, exceeds 2% max change)
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        rates[4] = 0.10e18;
        lowers[4] = 0.095e18;
        uppers[4] = 0.105e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(
                BaseTimelockedOracle.RateChangeTooLarge.selector,
                TENOR_90D, 0.05e18, 0.10e18, 0.05e18
            )
        );
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_AllowsFirstPostWithoutChangeCheck() public {
        _postSingleForecast(TENOR_90D, 0.05e18);

        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertEq(rate, 0.05e18);
        assertTrue(isValid);
    }

    function test_PostForecasts_AllowsRateChangeWithinLimit() public {
        _postSingleForecast(TENOR_90D, 0.05e18);
        vm.warp(block.timestamp + MIN_UPDATE_INTERVAL);

        // 1.5% change is within 2% limit
        _postSingleForecast(TENOR_90D, 0.065e18);

        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertEq(rate, 0.065e18);
        assertTrue(isValid);
    }

    // ============ Rate-Change Breaker: keyed to observation time (L-14) ============

    /// @dev Builds + signs a flat curve at `rate` attesting `observedAt`, returns args so the
    ///      caller can place `vm.expectRevert` immediately before `postForecasts`.
    function _prepareFlatPost(int256 rate, uint256 observedAt)
        internal
        view
        returns (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs,
            uint256 deadline,
            bytes[] memory sigs
        )
    {
        tenors = _defaultTenorBuckets();
        rates = new int256[](7);
        lowers = new int256[](7);
        uppers = new int256[](7);
        devs = new uint256[](7);
        for (uint256 i = 0; i < 7; i++) {
            rates[i] = rate;
            lowers[i] = rate - 0.005e18;
            uppers[i] = rate + 0.005e18;
            devs[i] = 0.003e18;
        }
        deadline = block.timestamp + DEADLINE_OFFSET;
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, oracle.forecastNonce(), deadline, observedAt);
        sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);
    }

    /// @dev A relayer must not be able to skip the maxRateChange breaker by delaying
    ///      submission until the prior observation ages out vs block.timestamp. The breaker
    ///      keys off the OBSERVATION-time gap, not the relay-time gap.
    function test_RateChangeBreaker_KeyedToObservationTime_NotRelayTime() public {
        // Anchor time explicitly via a constant base. (Caching block.timestamp into a local
        // and reusing it across vm.warp is miscompiled under viaIR, so derive the warp targets
        // and observation times from `base`, not from re-reading block.timestamp.)
        uint256 base = 1_000_000;
        vm.warp(base);
        _postAllForecasts(0.05e18); // tenor 7d (index 0) posted at 0.05, observedAt = base

        // Delayed relay: now is 1.2 * maxAge past the first observation. A relay-time gate
        // (now - prevObserved = 1.2*maxAge > maxAge) would skip the breaker.
        vm.warp(base + (MAX_AGE_SEC * 12) / 10);

        // The new observation is only 0.6 * maxAge newer than the first — still fresh vs now
        // (now - o2 = 0.6*maxAge <= maxAge) and WITHIN maxAge of the prior observation, so the
        // breaker must fire on the 10% jump (0.05 -> 0.15, exceeds the 2% maxRateChange).
        uint256 o2 = base + (MAX_AGE_SEC * 6) / 10;
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs,
            uint256 deadline,
            bytes[] memory sigs
        ) = _prepareFlatPost(0.15e18, o2);

        vm.expectRevert(
            abi.encodeWithSelector(
                BaseTimelockedOracle.RateChangeTooLarge.selector, TENOR_7D, int256(0.05e18), int256(0.15e18), uint256(0.10e18)
            )
        );
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, o2, deadline, sigs);
    }

    /// @dev A GENUINE gap between observations (wider than maxAge) still relaxes the breaker —
    ///      the fix re-keys the relaxation to observation time, it does not remove it. This is
    ///      the legitimate "resume after a real data outage" path.
    function test_RateChangeBreaker_GenuineObservationGap_RelaxesBreaker() public {
        uint256 base = 1_000_000; // explicit base; see note in the test above re: viaIR + vm.warp
        vm.warp(base);
        _postAllForecasts(0.05e18); // observedAt = base

        // Resume after a real outage: now is 2.5*maxAge later, and the new observation is
        // 2*maxAge newer than the prior one (a true data gap > maxAge), yet still fresh vs now.
        vm.warp(base + (MAX_AGE_SEC * 25) / 10);
        uint256 o2 = base + 2 * MAX_AGE_SEC;
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs,
            uint256 deadline,
            bytes[] memory sigs
        ) = _prepareFlatPost(0.15e18, o2);

        // 10% jump lands without RateChangeTooLarge because the observation gap exceeds maxAge.
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, o2, deadline, sigs);
        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_7D);
        assertTrue(isValid, "post lands");
        assertEq(rate, 0.15e18, "large jump allowed across a genuine observation gap");
    }

    // ============ CI Validation ============

    function test_PostForecasts_RevertsIfCILowerAboveRate() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        rates[4] = 0.05e18;
        lowers[4] = 0.06e18; // lower > rate — invalid
        uppers[4] = 0.07e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(abi.encodeWithSelector(FixedRatePricingOracle.CIInvalid.selector, TENOR_90D));
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_RevertsIfCIUpperBelowRate() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        rates[4] = 0.05e18;
        lowers[4] = 0.03e18;
        uppers[4] = 0.04e18; // upper < rate — invalid

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        uint256 nonce = oracle.forecastNonce();
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, nonce, deadline, observedAt);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(abi.encodeWithSelector(FixedRatePricingOracle.CIInvalid.selector, TENOR_90D));
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    // ============ Tenor Interpolation: Exact Match ============

    function test_GetBaseRate_ExactTenorMatch() public {
        _postAllForecasts(0.04e18);

        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(isValid);
        // TENOR_90D is index 4, so rate = 0.04e18 + 4 * 0.005e18 = 0.06e18
        assertEq(rate, 0.06e18);
    }

    // ============ Tenor Interpolation: Between Buckets ============

    function test_GetBaseRate_InterpolatesBetweenBuckets() public {
        _postTwoForecasts(TENOR_60D, 0.05e18, TENOR_90D, 0.10e18);

        (int256 rate, bool isValid) = oracle.getRateByTenor(75 days);
        assertTrue(isValid);
        assertEq(rate, 0.075e18);
    }

    function test_GetBaseRate_InterpolatesCorrectlyAtQuarterPoint() public {
        _postTwoForecasts(TENOR_60D, 0.04e18, TENOR_90D, 0.08e18);

        uint256[] memory tenors = new uint256[](1);
        tenors[0] = uint256(67.5 days);
        (int256[] memory rates, bool isValid) = oracle.getRates(tenors);
        assertTrue(isValid);
        // Linear interpolation: 0.04 + (0.08 - 0.04) * (7.5d / 30d) = 0.05e18
        assertEq(rates[0], 0.05e18);
    }

    // ============ Tenor Extrapolation ============

    function test_GetBaseRate_FailsClosedBeyondMaxBucket() public {
        _postSingleForecast(TENOR_365D, 0.08e18);

        // A tenor longer than the longest bucket has no posted data — the oracle
        // fails closed instead of flat-extrapolating the last bucket's rate.
        (int256 rate, bool isValid) = oracle.getRateByTenor(400 days);
        assertFalse(isValid);
        assertEq(rate, 0);

        // The exact longest bucket is a real data point and stays valid.
        (int256 maxRate, bool maxValid) = oracle.getRateByTenor(TENOR_365D);
        assertTrue(maxValid);
        assertEq(maxRate, 0.08e18);
    }

    function test_GetBaseRate_ExtrapolatesBelowMinBucket() public {
        _postSingleForecast(TENOR_7D, 0.03e18);

        (int256 rate, bool isValid) = oracle.getRateByTenor(1 days);
        assertTrue(isValid);
        assertEq(rate, 0.03e18);
    }

    // ============ Staleness ============

    function test_GetBaseRate_ReturnsFalseWhenStale() public {
        _postAllForecasts(0.05e18);

        vm.warp(block.timestamp + MAX_AGE_SEC + 1);

        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertFalse(isValid);
        assertEq(rate, 0);
    }

    function test_GetBaseRate_ReturnsTrueWhenFresh() public {
        _postAllForecasts(0.05e18);

        vm.warp(block.timestamp + MAX_AGE_SEC - 1);

        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(isValid);
    }

    function test_GetBaseRate_ReturnsFalseWhenNoForecastsPosted() public {
        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertFalse(isValid);
        assertEq(rate, 0);
    }

    // ============ Batch Posting ============

    function test_PostForecasts_BatchUpdatesAllTenors() public {
        _postAllForecasts(0.04e18);

        for (uint256 i = 0; i < 7; i++) {
            uint256 tenor = oracle.tenorBuckets(i);
            FixedRatePricingOracle.Forecast memory f = oracle.getForecast(tenor);
            int256 expectedRate = 0.04e18 + int256(i) * 0.005e18;
            assertEq(f.baseRate, expectedRate);
            assertEq(f.updatedAt, block.timestamp);
        }
    }

    function test_PostForecasts_RevertsOnEmptyArray() public {
        uint256[] memory tenors = new uint256[](0);
        int256[] memory rates = new int256[](0);
        int256[] memory lowers = new int256[](0);
        int256[] memory uppers = new int256[](0);
        uint256[] memory devs = new uint256[](0);

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        // Sign with empty arrays
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, oracle.forecastNonce(), deadline, observedAt);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(BaseTimelockedOracle.EmptyArray.selector);
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_RevertsOnArrayLengthMismatch() public {
        uint256[] memory tenors = new uint256[](2);
        int256[] memory rates = new int256[](1); // mismatched
        int256[] memory lowers = new int256[](2);
        int256[] memory uppers = new int256[](2);
        uint256[] memory devs = new uint256[](2);

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        // Sign (the digest doesn't matter since it'll revert on array check)
        bytes32 structHash = keccak256(abi.encode(
            oracle.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", oracle.domainSeparator(), structHash));
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(BaseTimelockedOracle.ArrayLengthMismatch.selector);
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    // ============ Partial Curve Rejection ============

    function test_PostForecasts_RevertsOnPartialCurve() public {
        uint256[] memory tenors = new uint256[](3);
        int256[] memory rates = new int256[](3);
        int256[] memory lowers = new int256[](3);
        int256[] memory uppers = new int256[](3);
        uint256[] memory devs = new uint256[](3);

        tenors[0] = TENOR_30D;
        tenors[1] = TENOR_90D;
        tenors[2] = TENOR_365D;
        for (uint256 i = 0; i < 3; i++) {
            rates[i] = 0.05e18;
            lowers[i] = 0.045e18;
            uppers[i] = 0.055e18;
            devs[i] = 0.003e18;
        }

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, oracle.forecastNonce(), deadline, observedAt);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.TenorCountMismatch.selector, 7, 3)
        );
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    // ============ Tenor Mismatch Rejection ============

    function test_PostForecasts_RevertsOnWrongTenor() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        tenors[5] = 999 days;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, oracle.forecastNonce(), deadline, observedAt);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.TenorMismatch.selector, TENOR_180D, 999 days)
        );
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_RevertsOnSwappedTenorOrder() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        tenors[3] = TENOR_90D;
        tenors[4] = TENOR_60D;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, oracle.forecastNonce(), deadline, observedAt);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.TenorMismatch.selector, TENOR_60D, TENOR_90D)
        );
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_RevertsOnDuplicateTenor() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        tenors[5] = TENOR_90D;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 digest = _computeDigest(tenors, rates, lowers, uppers, devs, oracle.forecastNonce(), deadline, observedAt);
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.TenorMismatch.selector, TENOR_180D, TENOR_90D)
        );
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    // ============ CI Storage/Retrieval ============

    function test_GetForecast_ReturnsFullStruct() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        rates[4] = 0.06e18;
        lowers[4] = 0.05e18;
        uppers[4] = 0.07e18;
        devs[4] = 0.004e18;

        _signAndPost(tenors, rates, lowers, uppers, devs);

        FixedRatePricingOracle.Forecast memory f = oracle.getForecast(TENOR_90D);
        assertEq(f.baseRate, 0.06e18);
        assertEq(f.ciLower, 0.05e18);
        assertEq(f.ciUpper, 0.07e18);
        assertEq(f.stdDev, 0.004e18);
        assertEq(f.updatedAt, block.timestamp);
    }

    // ============ Event Emission ============

    function test_PostForecasts_EmitsForecastUpdated() public {
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();

        vm.expectEmit(true, false, false, true);
        emit ForecastUpdated(
            TENOR_90D, DEFAULT_RATE, DEFAULT_RATE - 0.005e18, DEFAULT_RATE + 0.005e18, 0.003e18
        );

        _signAndPost(tenors, rates, lowers, uppers, devs);
    }

    // ============ Timelocked Max Age ============

    function test_QueueMaxAgeChange() public {
        vm.expectEmit(false, false, false, true);
        emit MaxAgeChangeQueued(3600, block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.queueMaxAgeChange(3600);

        (uint256 newMaxAgeSec, uint256 activationTime) = oracle.pendingMaxAgeChange();
        assertEq(newMaxAgeSec, 3600);
        assertEq(activationTime, block.timestamp + oracle.SIGNER_TIMELOCK());
    }

    function test_ActivateMaxAgeChange() public {
        oracle.queueMaxAgeChange(3600);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        vm.expectEmit(false, false, false, true);
        emit MaxAgeChangeActivated(MAX_AGE_SEC, 3600);
        oracle.activateMaxAgeChange();

        assertEq(oracle.maxAgeSec(), 3600);
    }

    function test_ActivateMaxAgeChange_RevertsBeforeTimelock() public {
        oracle.queueMaxAgeChange(3600);
        vm.expectRevert();
        oracle.activateMaxAgeChange();
    }

    function test_CancelMaxAgeChange() public {
        oracle.queueMaxAgeChange(3600);

        vm.expectEmit(false, false, false, true);
        emit MaxAgeChangeCancelled(3600);
        oracle.cancelMaxAgeChange();

        (, uint256 activationTime) = oracle.pendingMaxAgeChange();
        assertEq(activationTime, 0);
    }

    function test_CancelMaxAgeChange_RevertsIfNoPending() public {
        vm.expectRevert(BaseTimelockedOracle.NoPendingMaxAgeChange.selector);
        oracle.cancelMaxAgeChange();
    }

    function test_QueueMaxAgeChange_RevertsIfZero() public {
        vm.expectRevert(BaseTimelockedOracle.InvalidMaxAge.selector);
        oracle.queueMaxAgeChange(0);
    }

    /// @dev Audit L-16: `maxAgeSec` must not drop below the active posting cooldown,
    ///      or the oracle could go stale inside a window signers cannot refresh.
    function test_QueueMaxAgeChange_RevertsIfBelowMinUpdateInterval() public {
        // Raise the cooldown to 1h first (well within the 1-day maxAge).
        oracle.queueMinUpdateIntervalChange(3600);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateMinUpdateIntervalChange();

        vm.expectRevert(BaseTimelockedOracle.InvalidMaxAge.selector);
        oracle.queueMaxAgeChange(1800);
    }

    /// @dev Audit L-16: a maxAge change valid at queue time must be re-checked at
    ///      activation, since a separate min-interval change can land in between.
    function test_ActivateMaxAgeChange_RevertsIfMinUpdateIntervalRaisedDuringTimelock() public {
        // queue-time order: maxAge -> 1h is valid against the current 1s cooldown.
        oracle.queueMaxAgeChange(3600);
        // Concurrently raise the cooldown to 2h.
        oracle.queueMinUpdateIntervalChange(7200);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        oracle.activateMinUpdateIntervalChange();
        assertEq(oracle.minUpdateIntervalSec(), 7200);

        // maxAge 1h < cooldown 2h — stale value rejected at activation.
        vm.expectRevert(BaseTimelockedOracle.InvalidMaxAge.selector);
        oracle.activateMaxAgeChange();
    }

    /// @dev Both freshness params can be tightened within one timelock window:
    ///      queueMaxAgeChange accepts a value at or above the *pending* cooldown
    ///      even when it is below the active one.
    function test_QueueMaxAgeChange_ValidatesAgainstPendingMinUpdateInterval() public {
        // Active config: cooldown 1h, maxAge 1 day.
        oracle.queueMinUpdateIntervalChange(3600);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateMinUpdateIntervalChange();

        // Target config: both 30m. maxAge 30m is below the active 1h cooldown but
        // valid against the pending 30m cooldown, so both queue in the same window.
        oracle.queueMinUpdateIntervalChange(1800);
        oracle.queueMaxAgeChange(1800);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        // Activation is order-sensitive: the cooldown decrease must land first.
        oracle.activateMinUpdateIntervalChange();
        oracle.activateMaxAgeChange();

        assertEq(oracle.minUpdateIntervalSec(), 1800);
        assertEq(oracle.maxAgeSec(), 1800);
    }

    function test_QueueMaxAgeChange_RevertsIfBelowBothActiveAndPendingCooldown() public {
        oracle.queueMinUpdateIntervalChange(3600);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateMinUpdateIntervalChange();

        // Pending cooldown 45m; maxAge 30m violates both the active and pending value.
        oracle.queueMinUpdateIntervalChange(2700);
        vm.expectRevert(BaseTimelockedOracle.InvalidMaxAge.selector);
        oracle.queueMaxAgeChange(1800);
    }

    /// @dev A maxAge queued against a pending cooldown must not activate if that
    ///      cooldown change is cancelled — the activation-time invariant check
    ///      against the active value stays authoritative.
    function test_ActivateMaxAgeChange_RevertsIfPendingCooldownCancelled() public {
        oracle.queueMinUpdateIntervalChange(3600);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateMinUpdateIntervalChange();

        oracle.queueMinUpdateIntervalChange(1800);
        oracle.queueMaxAgeChange(1800);
        oracle.cancelMinUpdateIntervalChange();
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        // maxAge 30m < active cooldown 1h — rejected at activation.
        vm.expectRevert(BaseTimelockedOracle.InvalidMaxAge.selector);
        oracle.activateMaxAgeChange();
    }

    // ============ Timelocked Max Rate Change ============

    function test_QueueMaxRateChangeChange() public {
        vm.expectEmit(false, false, false, true);
        emit MaxRateChangeChangeQueued(0.05e18, block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.queueMaxRateChangeChange(0.05e18);

        (uint256 newMaxRateChangeWad, uint256 activationTime) = oracle.pendingMaxRateChangeChange();
        assertEq(newMaxRateChangeWad, 0.05e18);
        assertEq(activationTime, block.timestamp + oracle.SIGNER_TIMELOCK());
    }

    function test_ActivateMaxRateChangeChange() public {
        oracle.queueMaxRateChangeChange(0.05e18);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        vm.expectEmit(false, false, false, true);
        emit MaxRateChangeChangeActivated(MAX_RATE_CHANGE, 0.05e18);
        oracle.activateMaxRateChangeChange();

        assertEq(oracle.maxRateChangeWad(), 0.05e18);
    }

    function test_ActivateMaxRateChangeChange_RevertsBeforeTimelock() public {
        oracle.queueMaxRateChangeChange(0.05e18);
        vm.expectRevert();
        oracle.activateMaxRateChangeChange();
    }

    function test_CancelMaxRateChangeChange() public {
        oracle.queueMaxRateChangeChange(0.05e18);
        oracle.cancelMaxRateChangeChange();

        (, uint256 activationTime) = oracle.pendingMaxRateChangeChange();
        assertEq(activationTime, 0);
    }

    function test_CancelMaxRateChangeChange_RevertsIfNoPending() public {
        vm.expectRevert(BaseTimelockedOracle.NoPendingMaxRateChangeChange.selector);
        oracle.cancelMaxRateChangeChange();
    }

    function test_QueueMaxRateChangeChange_RevertsIfZero() public {
        vm.expectRevert(BaseTimelockedOracle.InvalidMaxRateChange.selector);
        oracle.queueMaxRateChangeChange(0);
    }

    // ============ Timelocked Rate Bounds ============

    function test_QueueRateBoundsChange() public {
        vm.expectEmit(false, false, false, true);
        emit RateBoundsChangeQueued(-0.05e18, 1e18, block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.queueRateBoundsChange(-0.05e18, 1e18);

        (int256 newMin, int256 newMax, uint256 activationTime) = oracle.pendingRateBoundsChange();
        assertEq(newMin, -0.05e18);
        assertEq(newMax, 1e18);
        assertEq(activationTime, block.timestamp + oracle.SIGNER_TIMELOCK());
    }

    function test_ActivateRateBoundsChange() public {
        oracle.queueRateBoundsChange(-0.05e18, 1e18);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        vm.expectEmit(false, false, false, true);
        emit RateBoundsChangeActivated(MIN_RATE_BOUND, MAX_RATE_BOUND, -0.05e18, 1e18, false);
        oracle.activateRateBoundsChange();

        assertEq(oracle.minRateBoundWad(), -0.05e18);
        assertEq(oracle.maxRateBoundWad(), 1e18);
    }

    function test_ActivateRateBoundsChange_RevertsBeforeTimelock() public {
        oracle.queueRateBoundsChange(-0.05e18, 1e18);
        vm.expectRevert();
        oracle.activateRateBoundsChange();
    }

    function test_CancelRateBoundsChange() public {
        oracle.queueRateBoundsChange(-0.05e18, 1e18);
        oracle.cancelRateBoundsChange();

        (,, uint256 activationTime) = oracle.pendingRateBoundsChange();
        assertEq(activationTime, 0);
    }

    function test_CancelRateBoundsChange_RevertsIfNoPending() public {
        vm.expectRevert(BaseTimelockedOracle.NoPendingRateBoundsChange.selector);
        oracle.cancelRateBoundsChange();
    }

    function test_QueueRateBoundsChange_RevertsIfMaxLessThanMin() public {
        vm.expectRevert(BaseTimelockedOracle.InvalidBounds.selector);
        oracle.queueRateBoundsChange(1e18, 0.50e18);
    }

    function test_QueueRateBoundsChange_RevertsIfExceedsAbsoluteLimits() public {
        vm.expectRevert(BaseTimelockedOracle.BoundsExceedAbsoluteLimits.selector);
        oracle.queueRateBoundsChange(ABSOLUTE_MIN_RATE, ABSOLUTE_MAX_RATE + 1);
    }

    // ============ Audit L-08: bounds re-checked at read time ============

    /// @dev The default setUp uses `MAX_AGE_SEC = 1 day` so it can't keep rates fresh
    ///      across a 3-day timelock activation. These tests swap in an oracle whose
    ///      `maxAgeSec` equals `SIGNER_TIMELOCK`, so the L-08 read-time bound check
    ///      is exercised on fresh stored rates — the actual scenario the audit flags.
    function _swapInLongMaxAgeOracle() internal {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        oracle = new FixedRatePricingOracle(
            "Aave USDC Fixed Rate Forecast (long maxAge)",
            3 days, // == SIGNER_TIMELOCK; rates stay fresh through the timelock wait
            MAX_RATE_CHANGE,
            MAX_RATE_BOUND,
            MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE,
            ABSOLUTE_MIN_RATE,
            MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(),
            signers,
            1,
            true
        );
    }

    /// @dev Reproduces the exact L-08 state — fresh stored rates (`updatedAt > 0`)
    ///      that violate the *currently active* bounds — and asserts the read-time
    ///      check in `_getRatesInternalWith` invalidates the read.
    ///
    ///      The normal governance paths (strict activation refuses, forced
    ///      activation prunes) make this state unreachable through `activate*`, so
    ///      the bound is lowered directly in storage via `stdstore`. That keeps the
    ///      forecasts intact and fresh — proving the invalidation is the bounds
    ///      check itself, not staleness or missing data. A regression that removes
    ///      the read-time check fails this test.
    function test_GetRates_ReadTimeCheck_InvalidatesStoredRateExceedingUpperBound() public {
        _swapInLongMaxAgeOracle();
        _postAllForecasts(0.05e18); // tenors 0..6 → rates 0.050 .. 0.080

        (int256 rateBefore, bool validBefore) = oracle.getRateByTenor(TENOR_365D);
        assertTrue(validBefore, "valid before bound manipulation");
        assertEq(rateBefore, 0.08e18, "365d rate at top of curve");

        // Lower the active upper bound directly — bypassing activation entirely —
        // so the stored 0.080 rate now exceeds it while staying fresh.
        stdstore.target(address(oracle)).sig("maxRateBoundWad()").checked_write_int(int256(0.07e18));
        assertEq(oracle.maxRateBoundWad(), 0.07e18, "upper bound lowered via storage write");

        (, bool validAfter) = oracle.getRateByTenor(TENOR_365D);
        assertFalse(validAfter, "read-time check invalidates out-of-bounds stored rate");

        // Any tenor in the same batch must also report invalid — check is per-batch.
        (, bool valid7d) = oracle.getRateByTenor(TENOR_7D);
        assertFalse(valid7d, "in-bound tenor still invalid because batch is invalid");

        // Forecast is still fresh — the invalidation is the bounds check, not staleness.
        (,,,, uint256 updatedAt) = oracle.forecasts(TENOR_365D);
        assertGt(updatedAt, 0, "stored forecast still fresh");
    }

    function test_GetRates_ReadTimeCheck_InvalidatesStoredRateBelowLowerBound() public {
        _swapInLongMaxAgeOracle();
        _postAllForecasts(0.05e18); // shortest-tenor rate is 0.050

        // Raise the active lower bound above the 7d stored rate (0.050).
        stdstore.target(address(oracle)).sig("minRateBoundWad()").checked_write_int(int256(0.06e18));
        assertEq(oracle.minRateBoundWad(), 0.06e18, "lower bound raised via storage write");

        (, bool valid) = oracle.getRateByTenor(TENOR_7D);
        assertFalse(valid, "read-time check invalidates below-bound stored rate");

        (,,,, uint256 updatedAt) = oracle.forecasts(TENOR_7D);
        assertGt(updatedAt, 0, "stored forecast still fresh");
    }

    function test_GetRates_ReadTimeCheck_BatchReturnsZeroedRates() public {
        _swapInLongMaxAgeOracle();
        _postAllForecasts(0.05e18);

        stdstore.target(address(oracle)).sig("maxRateBoundWad()").checked_write_int(int256(0.07e18));

        uint256[] memory tenors = new uint256[](3);
        tenors[0] = TENOR_7D;
        tenors[1] = TENOR_30D;
        tenors[2] = TENOR_90D;

        (int256[] memory rates, bool valid) = oracle.getRates(tenors);
        assertFalse(valid, "batch invalid when any stored bucket exceeds bounds");
        for (uint256 i = 0; i < rates.length; i++) {
            assertEq(rates[i], 0, "invalid batch returns zeroed rates");
        }
    }

    function test_GetRates_StillValid_WhenBoundsTightenedButStoredRatesAllInside() public {
        _swapInLongMaxAgeOracle();
        _postAllForecasts(0.05e18); // 0.050 .. 0.080

        // Tighten to a window that still contains every stored rate.
        oracle.queueRateBoundsChange(0.04e18, 0.10e18);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateRateBoundsChange();

        (int256 rate, bool valid) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(valid, "still valid when bounds tighten but rates remain inside");
        assertEq(rate, 0.07e18);
    }

    // ============ Audit L-08: strict-mode bound activation ============

    /// @dev Strict-mode activation (the existing zero-arg overload) reverts if any
    ///      currently-stored rate would violate the new bounds. Prevents accidentally
    ///      tipping the oracle into the `isValid=false` window that the read-time
    ///      check produces.
    function test_ActivateRateBoundsChange_Strict_RevertsIfStoredRateOutsideNewBounds() public {
        _swapInLongMaxAgeOracle();
        _postAllForecasts(0.05e18); // 0.050 .. 0.080 across the 7 buckets

        // Tighten upper bound below the longest-tenor stored rate.
        oracle.queueRateBoundsChange(MIN_RATE_BOUND, 0.07e18);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        vm.expectRevert(
            abi.encodeWithSelector(
                BaseTimelockedOracle.StoredRateOutsideNewBounds.selector,
                TENOR_180D,
                int256(0.075e18),
                MIN_RATE_BOUND,
                int256(0.07e18)
            )
        );
        oracle.activateRateBoundsChange();

        // Bounds unchanged, pending change still queued.
        assertEq(oracle.maxRateBoundWad(), MAX_RATE_BOUND, "max bound unchanged on revert");
        (,, uint256 activationTime) = oracle.pendingRateBoundsChange();
        assertGt(activationTime, 0, "pending change still queued");
    }

    function test_ActivateRateBoundsChange_Strict_SucceedsWhenAllStoredRatesInside() public {
        _swapInLongMaxAgeOracle();
        _postAllForecasts(0.05e18);

        // Tighten to a window that still contains every stored rate.
        oracle.queueRateBoundsChange(0.04e18, 0.10e18);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateRateBoundsChange();

        assertEq(oracle.minRateBoundWad(), 0.04e18);
        assertEq(oracle.maxRateBoundWad(), 0.10e18);
        (int256 rate, bool valid) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(valid, "oracle remains valid through graceful activation");
        assertEq(rate, 0.07e18);
    }

    function test_ActivateRateBoundsChange_Strict_SucceedsWhenNoPostsExist() public {
        // First-ever bound change before any rate is posted should not be blocked
        // by the strict check — never-posted buckets are skipped.
        oracle.queueRateBoundsChange(0.01e18, 0.40e18);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateRateBoundsChange();

        assertEq(oracle.minRateBoundWad(), 0.01e18);
        assertEq(oracle.maxRateBoundWad(), 0.40e18);
    }

    function test_ActivateRateBoundsChange_Force_AllowsOutOfBoundsActivation() public {
        _swapInLongMaxAgeOracle();
        _postAllForecasts(0.05e18);

        oracle.queueRateBoundsChange(MIN_RATE_BOUND, 0.07e18);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        vm.expectEmit(false, false, false, true);
        emit StoredRatesReset();
        vm.expectEmit(false, false, false, true);
        emit RateBoundsChangeActivated(MIN_RATE_BOUND, MAX_RATE_BOUND, MIN_RATE_BOUND, 0.07e18, true);
        oracle.activateRateBoundsChange(true);

        assertEq(oracle.maxRateBoundWad(), 0.07e18);

        // Stored forecasts have been pruned — read returns invalid.
        (, bool valid) = oracle.getRateByTenor(TENOR_180D);
        assertFalse(valid, "oracle returns invalid after force-activation cleared state");

        // Confirm prune at the storage layer: every bucket's updatedAt is now 0.
        for (uint256 i = 0; i < 7; i++) {
            (,,,, uint256 updatedAt) = oracle.forecasts(_defaultTenorBuckets()[i]);
            assertEq(updatedAt, 0, "forecast bucket cleared by force-activation");
        }
    }

    /// @dev The canonical recovery path: after a forced bound activation, the keeper
    ///      lands a single in-bounds curve and the oracle becomes valid again. The
    ///      delta check inside `_validateRateVector` is skipped because the pruned
    ///      buckets have `prevUpdatedAt == 0`, so the keeper does not need a
    ///      `maxRateChangeWad` increase or a `maxAgeSec` staleness wait.
    function test_ActivateRateBoundsChange_Force_SinglePostRestoresValidity() public {
        _swapInLongMaxAgeOracle();
        _postAllForecasts(0.05e18); // 0.050 .. 0.080

        // Pick a tighten that would normally exceed maxRateChangeWad in one step:
        // old 0.080 → must come down past 0.07 with maxRateChangeWad = 0.02. The
        // unconstrained delta is 0.08 - 0.07 = 0.01 (fits), but compress the
        // curve to make this realistic: tighten to [0, 0.05] so every stored
        // rate above 0.05 is out of bounds and the keeper would need rates ≥
        // 0.03 apart from the stored ones at 0.07 / 0.075 / 0.08 (deltas of
        // 0.02 / 0.025 / 0.03). Without prune the delta check would block the
        // post; with prune it lands cleanly.
        oracle.queueRateBoundsChange(MIN_RATE_BOUND, 0.05e18);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateRateBoundsChange(true);

        // Single in-bounds post — flat 0.04 across the curve, well inside [0, 0.05].
        uint256[] memory tenors = _defaultTenorBuckets();
        int256[] memory rates = new int256[](7);
        int256[] memory lowers = new int256[](7);
        int256[] memory uppers = new int256[](7);
        uint256[] memory devs = new uint256[](7);
        for (uint256 i = 0; i < 7; i++) {
            rates[i] = 0.04e18;
            lowers[i] = 0.035e18;
            uppers[i] = 0.045e18;
            devs[i] = 0.003e18;
        }
        _signAndPost(tenors, rates, lowers, uppers, devs);

        (int256 rate, bool valid) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(valid, "oracle restored to valid after single in-bounds post");
        assertEq(rate, 0.04e18, "newly posted rate served");
    }

    /// @dev L-21 regression: a forced bound activation must also reset the posting
    ///      cadence (`lastPostTimestamp = 0`), not just prune stored rates. Otherwise
    ///      a fresh post landed during the timelock window leaves the cadence clock
    ///      "hot", and the documented single recovery post is rejected by
    ///      `_validateTenorsAndCadence` with `UpdateTooFrequent` until
    ///      `minUpdateIntervalSec` elapses — re-opening the very isValid=false window
    ///      the force path exists to close.
    ///
    ///      The pre-existing `_SinglePostRestoresValidity` test cannot catch this: it
    ///      posts *before* the 3-day timelock warp, so the cadence clock is already
    ///      cold (3 days ≫ cooldown) by recovery time regardless of the reset.
    function test_ActivateRateBoundsChange_Force_ResetsCadenceForImmediateRecovery() public {
        // maxAge long enough to survive the timelock, with a *meaningful* posting
        // cooldown (1h) so a recent post would otherwise block immediate recovery.
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        oracle = new FixedRatePricingOracle(
            "Fixed Rate (1h cooldown)",
            3 days, // maxAgeSec == SIGNER_TIMELOCK: rates stay fresh through the wait
            MAX_RATE_CHANGE,
            MAX_RATE_BOUND,
            MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE,
            ABSOLUTE_MIN_RATE,
            1 hours, // minUpdateIntervalSec
            _defaultTenorBuckets(),
            signers,
            1,
            true
        );

        // Queue a tighten that the about-to-be-posted curve will violate.
        oracle.queueRateBoundsChange(0.10e18, 0.20e18);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        // Keeper posts a fresh curve *just before* activation (rates 0.050..0.080,
        // in-bounds vs the still-active [0, 0.50]). This sets the cadence clock to now.
        _postAllForecasts(0.05e18);
        assertEq(oracle.lastPostTimestamp(), block.timestamp, "post set cadence clock");

        // Force-activate into [0.10, 0.20]: stored 0.050..0.080 sit below the new
        // floor, so strict mode would revert — force prunes and (L-21) resets cadence.
        oracle.activateRateBoundsChange(true);
        assertEq(oracle.lastPostTimestamp(), 0, "forced activation reset cadence clock");

        // Immediate single recovery post inside the new bounds must land, even though only
        // 1s < 1h has elapsed since the pre-activation post. It must be observed after that
        // post (highestObservedAt survives the reset), hence the one-second step.
        vm.warp(vm.getBlockTimestamp() + 1);
        _postAllForecasts(0.11e18); // 0.110..0.140, all within [0.10, 0.20]

        (int256 rate, bool valid) = oracle.getRateByTenor(TENOR_7D);
        assertTrue(valid, "recovery post restored validity within the cooldown window");
        assertEq(rate, 0.11e18, "recovery curve served");
    }

    // ============ Timelocked Min Update Interval ============

    function test_QueueMinUpdateIntervalChange() public {
        vm.expectEmit(false, false, false, true);
        emit MinUpdateIntervalChangeQueued(3600, block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.queueMinUpdateIntervalChange(3600);

        (uint256 newInterval, uint256 activationTime) = oracle.pendingMinUpdateIntervalChange();
        assertEq(newInterval, 3600);
        assertEq(activationTime, block.timestamp + oracle.SIGNER_TIMELOCK());
    }

    function test_ActivateMinUpdateIntervalChange() public {
        oracle.queueMinUpdateIntervalChange(3600);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        vm.expectEmit(false, false, false, true);
        emit MinUpdateIntervalChangeActivated(MIN_UPDATE_INTERVAL, 3600);
        oracle.activateMinUpdateIntervalChange();

        assertEq(oracle.minUpdateIntervalSec(), 3600);
    }

    function test_ActivateMinUpdateIntervalChange_RevertsBeforeTimelock() public {
        oracle.queueMinUpdateIntervalChange(3600);
        vm.expectRevert();
        oracle.activateMinUpdateIntervalChange();
    }

    function test_CancelMinUpdateIntervalChange() public {
        oracle.queueMinUpdateIntervalChange(3600);
        oracle.cancelMinUpdateIntervalChange();

        (, uint256 activationTime) = oracle.pendingMinUpdateIntervalChange();
        assertEq(activationTime, 0);
    }

    function test_CancelMinUpdateIntervalChange_RevertsIfNoPending() public {
        vm.expectRevert(BaseTimelockedOracle.NoPendingMinUpdateIntervalChange.selector);
        oracle.cancelMinUpdateIntervalChange();
    }

    function test_QueueMinUpdateIntervalChange_RevertsIfZero() public {
        vm.expectRevert(BaseTimelockedOracle.InvalidMinUpdateInterval.selector);
        oracle.queueMinUpdateIntervalChange(0);
    }

    /// @dev Audit L-16: the posting cooldown must not exceed `maxAgeSec`, or the
    ///      oracle could go stale before a signed refresh post is allowed.
    function test_QueueMinUpdateIntervalChange_RevertsIfAboveMaxAge() public {
        vm.expectRevert(BaseTimelockedOracle.InvalidMinUpdateInterval.selector);
        oracle.queueMinUpdateIntervalChange(MAX_AGE_SEC + 1);
    }

    function test_QueueMinUpdateIntervalChange_AllowsEqualToMaxAge() public {
        oracle.queueMinUpdateIntervalChange(MAX_AGE_SEC);
        (uint256 newInterval,) = oracle.pendingMinUpdateIntervalChange();
        assertEq(newInterval, MAX_AGE_SEC);
    }

    /// @dev Audit L-16: a cooldown change valid at queue time must be re-checked at
    ///      activation, since a separate maxAge change can shrink the ceiling first.
    function test_ActivateMinUpdateIntervalChange_RevertsIfMaxAgeLoweredDuringTimelock() public {
        // queue-time order: cooldown -> 2h is valid against the current 1-day maxAge.
        oracle.queueMinUpdateIntervalChange(7200);
        // Concurrently shrink maxAge to 1h.
        oracle.queueMaxAgeChange(3600);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        oracle.activateMaxAgeChange();
        assertEq(oracle.maxAgeSec(), 3600);

        // cooldown 2h > maxAge 1h — stale value rejected at activation.
        vm.expectRevert(BaseTimelockedOracle.InvalidMinUpdateInterval.selector);
        oracle.activateMinUpdateIntervalChange();
    }

    /// @dev Both freshness params can be raised within one timelock window:
    ///      queueMinUpdateIntervalChange accepts a value at or below the *pending*
    ///      maxAge even when it is above the active one.
    function test_QueueMinUpdateIntervalChange_ValidatesAgainstPendingMaxAge() public {
        // Target config: both 2 days (active maxAge is 1 day). The cooldown queues
        // against the pending maxAge, so both land in the same window.
        oracle.queueMaxAgeChange(2 days);
        oracle.queueMinUpdateIntervalChange(2 days);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        // Activation is order-sensitive: the maxAge increase must land first.
        oracle.activateMaxAgeChange();
        oracle.activateMinUpdateIntervalChange();

        assertEq(oracle.maxAgeSec(), 2 days);
        assertEq(oracle.minUpdateIntervalSec(), 2 days);
    }

    function test_QueueMinUpdateIntervalChange_RevertsIfAboveBothActiveAndPendingMaxAge() public {
        oracle.queueMaxAgeChange(2 days);
        vm.expectRevert(BaseTimelockedOracle.InvalidMinUpdateInterval.selector);
        oracle.queueMinUpdateIntervalChange(2 days + 1);
    }

    function test_SetTenorBuckets_QueueAndActivate() public {
        uint256[] memory newTenors = new uint256[](3);
        newTenors[0] = 30 days;
        newTenors[1] = 90 days;
        newTenors[2] = 365 days;

        // After initial setUp, setTenorBuckets queues a timelocked change
        oracle.setTenorBuckets(newTenors);
        assertEq(oracle.tenorBucketCount(), 7); // still old buckets

        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateTenorBucketsChange();
        assertEq(oracle.tenorBucketCount(), 3);
    }

    function test_SetTenorBuckets_RevertsOnEmpty() public {
        uint256[] memory empty = new uint256[](0);
        vm.expectRevert(BaseTimelockedOracle.EmptyArray.selector);
        oracle.setTenorBuckets(empty);
    }

    function test_SetTenorBuckets_RevertsIfNotSorted() public {
        uint256[] memory unsorted = new uint256[](3);
        unsorted[0] = 90 days;
        unsorted[1] = 30 days;
        unsorted[2] = 365 days;

        vm.expectRevert(BaseTimelockedOracle.TenorBucketsNotSorted.selector);
        oracle.setTenorBuckets(unsorted);
    }

    function test_SetTenorBuckets_RevertsIfDuplicates() public {
        uint256[] memory dupes = new uint256[](3);
        dupes[0] = 30 days;
        dupes[1] = 30 days;
        dupes[2] = 90 days;

        vm.expectRevert(BaseTimelockedOracle.TenorBucketsNotSorted.selector);
        oracle.setTenorBuckets(dupes);
    }

    // ============ MAX_TENOR_BUCKETS Cap ============
    // Guards against a governance misconfiguration that bloats the tenor set to the
    // point where a full-vector post or LP-valuation batch read can't fit in gas.

    /// @dev Strictly-increasing tenor array of length `n` (1d, 2d, ... n*1d).
    function _nSortedTenors(uint256 n) internal pure returns (uint256[] memory) {
        uint256[] memory buckets = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            buckets[i] = (i + 1) * 1 days;
        }
        return buckets;
    }

    function test_Constructor_RevertsIfTooManyTenorBuckets() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        uint256 max = oracle.MAX_TENOR_BUCKETS();
        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.TooManyTenorBuckets.selector, max + 1, max)
        );
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _nSortedTenors(max + 1), signers, 1, true
        );
    }

    function test_Constructor_AcceptsExactlyMaxTenorBuckets() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        uint256 max = oracle.MAX_TENOR_BUCKETS();
        FixedRatePricingOracle capped = new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _nSortedTenors(max), signers, 1, true
        );
        assertEq(capped.tenorBucketCount(), max);
    }

    function test_SetTenorBuckets_RevertsIfTooMany() public {
        uint256 max = oracle.MAX_TENOR_BUCKETS();
        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.TooManyTenorBuckets.selector, max + 1, max)
        );
        oracle.setTenorBuckets(_nSortedTenors(max + 1));
    }

    function test_SetTenorBuckets_AcceptsExactlyMax() public {
        uint256 max = oracle.MAX_TENOR_BUCKETS();
        // Queues without reverting; old buckets stay live until activation.
        oracle.setTenorBuckets(_nSortedTenors(max));
        (uint256[] memory queued, uint256 activationTime) = oracle.pendingTenorBucketsChange();
        assertEq(queued.length, max);
        assertGt(activationTime, 0);
    }

    // setReferenceRate no-op was removed — FixedRatePricingOracle no longer implements IKairosOracle

    // ============ Edge Cases ============

    function test_GetBaseRate_WorksWithSingleBucket() public {
        // Deploy fresh oracle for single-bucket test
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        FixedRatePricingOracle singleOracle = new FixedRatePricingOracle(
            "single", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _singleTenorBucket(TENOR_90D), signers, 1, true
        );

        uint256[] memory tenors = new uint256[](1);
        int256[] memory rates = new int256[](1);
        int256[] memory lowers = new int256[](1);
        int256[] memory uppers = new int256[](1);
        uint256[] memory devs = new uint256[](1);

        tenors[0] = TENOR_90D;
        rates[0] = 0.05e18;
        lowers[0] = 0.045e18;
        uppers[0] = 0.055e18;
        devs[0] = 0.003e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 structHash = keccak256(abi.encode(
            singleOracle.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", singleOracle.domainSeparator(), structHash));
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);
        singleOracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);

        // Below the only bucket: clamp to that bucket's rate.
        (int256 rate, bool isValid) = singleOracle.getRateByTenor(TENOR_30D);
        assertTrue(isValid);
        assertEq(rate, 0.05e18);

        // The exact bucket reads valid.
        (rate, isValid) = singleOracle.getRateByTenor(TENOR_90D);
        assertTrue(isValid);
        assertEq(rate, 0.05e18);

        // Above the only bucket: fail closed — no posted data to extrapolate.
        (rate, isValid) = singleOracle.getRateByTenor(TENOR_365D);
        assertFalse(isValid);
        assertEq(rate, 0);
    }

    function test_PostForecasts_OverwritesPreviousForecast() public {
        _postSingleForecast(TENOR_90D, 0.05e18);
        vm.warp(block.timestamp + MIN_UPDATE_INTERVAL);
        _postSingleForecast(TENOR_90D, 0.06e18);

        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(isValid);
        assertEq(rate, 0.06e18);
    }

    function test_GetBaseRate_ZeroTenor() public {
        _postSingleForecast(TENOR_7D, 0.03e18);

        (int256 rate, bool isValid) = oracle.getRateByTenor(0);
        assertTrue(isValid);
        assertEq(rate, 0.03e18);
    }

    // ============ Removed Tenor Not Served ============

    function test_GetBaseRate_RemovedTenorNotServed() public {
        _postAllForecasts(0.04e18);

        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(isValid);
        assertEq(rate, 0.06e18);

        uint256[] memory newBuckets = new uint256[](6);
        newBuckets[0] = TENOR_7D;
        newBuckets[1] = TENOR_14D;
        newBuckets[2] = TENOR_30D;
        newBuckets[3] = TENOR_60D;
        newBuckets[4] = TENOR_180D;
        newBuckets[5] = TENOR_365D;

        // Queue and activate timelocked tenor bucket change
        oracle.setTenorBuckets(newBuckets);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateTenorBucketsChange();

        uint256[] memory tenors = new uint256[](6);
        int256[] memory rates = new int256[](6);
        int256[] memory lowers = new int256[](6);
        int256[] memory uppers = new int256[](6);
        uint256[] memory devs = new uint256[](6);
        for (uint256 i = 0; i < 6; i++) {
            tenors[i] = newBuckets[i];
            rates[i] = 0.05e18;
            lowers[i] = 0.045e18;
            uppers[i] = 0.055e18;
            devs[i] = 0.003e18;
        }
        _signAndPost(tenors, rates, lowers, uppers, devs);

        (rate, isValid) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(isValid);
        assertEq(rate, 0.05e18);
    }

    // ============ Uninitialized Bucket After setTenorBuckets ============

    function test_GetBaseRate_RejectsAfterTenorBucketsExpanded() public {
        _postAllForecasts(0.04e18);

        uint256[] memory newBuckets = new uint256[](8);
        newBuckets[0] = TENOR_7D;
        newBuckets[1] = TENOR_14D;
        newBuckets[2] = TENOR_30D;
        newBuckets[3] = 45 days;
        newBuckets[4] = TENOR_60D;
        newBuckets[5] = TENOR_90D;
        newBuckets[6] = TENOR_180D;
        newBuckets[7] = TENOR_365D;

        // Queue and activate timelocked tenor bucket change
        oracle.setTenorBuckets(newBuckets);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateTenorBucketsChange();

        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertFalse(isValid);
        assertEq(rate, 0);

        (rate, isValid) = oracle.getRateByTenor(40 days);
        assertFalse(isValid);
        assertEq(rate, 0);
    }

    /// @dev L-17 regression: activating a tenor-bucket change must clear stored rates,
    ///      not just reset the cadence. When the new set overlaps the old (a subset or
    ///      reorder with no brand-new tenor), every new bucket keeps a *fresh* stored
    ///      rate from the prior configuration, so the read interpolates an unattested
    ///      curve over the new set instead of failing closed until a fresh full-curve
    ///      post lands. The rates here are posted AFTER the timelock warp, so they are
    ///      0s old at read time — isolating the reset (not staleness) as the cause of
    ///      the fail-closed behaviour.
    function test_GetBaseRate_FailsClosedAfterOverlappingTenorChange() public {
        // Queue a change to a strict subset of the current 7 tenors (every new tenor
        // also exists in the old set, so without the reset their rates survive fresh).
        uint256[] memory subset = new uint256[](3);
        subset[0] = TENOR_30D;
        subset[1] = TENOR_90D;
        subset[2] = TENOR_365D;
        oracle.setTenorBuckets(subset);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        // Keep the oracle live: post the OLD 7-tenor curve right before activation, so
        // the overlapping tenors carry a fresh (updatedAt == now) stored rate.
        _postAllForecasts(0.05e18);

        oracle.activateTenorBucketsChange();

        // Every new bucket — and any tenor interpolated between them — must read invalid
        // until a fresh curve is posted on the new set, despite the fresh prior rates.
        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertFalse(isValid, "exact overlapping bucket must fail closed after change");
        assertEq(rate, 0);
        (, isValid) = oracle.getRateByTenor(TENOR_30D);
        assertFalse(isValid, "lowest overlapping bucket must fail closed");
        (, isValid) = oracle.getRateByTenor(60 days);
        assertFalse(isValid, "interpolated tenor between survivors must fail closed");

        // A fresh full-curve post on the new set restores validity (oracle not bricked).
        vm.warp(vm.getBlockTimestamp() + 1);
        uint256[] memory t = new uint256[](3);
        int256[] memory r = new int256[](3);
        int256[] memory lo = new int256[](3);
        int256[] memory hi = new int256[](3);
        uint256[] memory dv = new uint256[](3);
        for (uint256 i = 0; i < 3; i++) {
            t[i] = subset[i];
            r[i] = 0.05e18;
            lo[i] = 0.045e18;
            hi[i] = 0.055e18;
            dv[i] = 0.003e18;
        }
        _signAndPost(t, r, lo, hi, dv);

        (rate, isValid) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(isValid, "fresh post on the new set restores validity");
        assertEq(rate, 0.05e18);
    }

    // ============ Timelocked Signer Management ============

    function test_QueueAddSigner() public {
        vm.expectEmit(true, false, false, true);
        emit SignerChangeQueued(signer2, true, block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.queueAddSigner(signer2);

        (address signer, bool isAddition, uint256 activationTime) = oracle.pendingSignerChange();
        assertEq(signer, signer2);
        assertTrue(isAddition);
        assertEq(activationTime, block.timestamp + oracle.SIGNER_TIMELOCK());
    }

    function test_QueueAddSigner_RevertsForNonOwner() public {
        vm.prank(nonOwner);
        vm.expectRevert();
        oracle.queueAddSigner(signer2);
    }

    function test_QueueAddSigner_RevertsIfAlreadySigner() public {
        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.SignerAlreadyAuthorized.selector, signer1)
        );
        oracle.queueAddSigner(signer1);
    }

    function test_QueueAddSigner_RevertsIfZeroAddress() public {
        vm.expectRevert(BaseTimelockedOracle.InvalidSignerAddress.selector);
        oracle.queueAddSigner(address(0));
    }

    function test_ActivateSignerChange_AddsSignerAfterTimelock() public {
        oracle.queueAddSigner(signer2);

        // Cannot activate before timelock
        vm.expectRevert(
            abi.encodeWithSelector(
                BaseTimelockedOracle.TimelockNotElapsed.selector,
                block.timestamp + oracle.SIGNER_TIMELOCK()
            )
        );
        oracle.activateSignerChange();

        // Advance past timelock
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        vm.expectEmit(true, false, false, false);
        emit SignerAdded(signer2);
        oracle.activateSignerChange();

        assertTrue(oracle.isSigner(signer2));
        assertEq(oracle.signerCount(), 2);
    }

    function test_QueueRemoveSigner() public {
        // First add signer2 so we can test removal
        oracle.queueAddSigner(signer2);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateSignerChange();

        oracle.queueRemoveSigner(signer2);
        (address signer, bool isAddition,) = oracle.pendingSignerChange();
        assertEq(signer, signer2);
        assertFalse(isAddition);
    }

    function test_QueueRemoveSigner_RevertsIfNotSigner() public {
        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.SignerNotAuthorized.selector, signer2)
        );
        oracle.queueRemoveSigner(signer2);
    }

    function test_ActivateSignerChange_RemovesSignerAfterTimelock() public {
        // Add signer2 first
        oracle.queueAddSigner(signer2);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateSignerChange();
        assertEq(oracle.signerCount(), 2);

        // Queue removal of signer2
        oracle.queueRemoveSigner(signer2);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        vm.expectEmit(true, false, false, false);
        emit SignerRemoved(signer2);
        oracle.activateSignerChange();

        assertFalse(oracle.isSigner(signer2));
        assertEq(oracle.signerCount(), 1);
    }

    function test_ActivateSignerChange_RevertsIfRemovalBreaksThreshold() public {
        // Only 1 signer with requiredSignatures=1. Cannot remove.
        oracle.queueRemoveSigner(signer1);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        vm.expectRevert(BaseTimelockedOracle.InvalidRequiredSignatures.selector);
        oracle.activateSignerChange();
    }

    function test_CancelSignerChange() public {
        oracle.queueAddSigner(signer2);

        vm.expectEmit(true, false, false, true);
        emit SignerChangeCancelled(signer2, true);
        oracle.cancelSignerChange();

        (,, uint256 activationTime) = oracle.pendingSignerChange();
        assertEq(activationTime, 0);
    }

    function test_CancelSignerChange_RevertsIfNoPending() public {
        vm.expectRevert(BaseTimelockedOracle.NoPendingSignerChange.selector);
        oracle.cancelSignerChange();
    }

    function test_ActivateSignerChange_RevertsIfNoPending() public {
        vm.expectRevert(BaseTimelockedOracle.NoPendingSignerChange.selector);
        oracle.activateSignerChange();
    }

    // ============ Timelocked Threshold Changes ============

    function test_QueueRequiredSignatures() public {
        // Add signer2 first so threshold 2 is valid
        oracle.queueAddSigner(signer2);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateSignerChange();

        vm.expectEmit(false, false, false, true);
        emit ThresholdChangeQueued(2, block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.queueRequiredSignatures(2);

        (uint256 newThreshold, uint256 activationTime) = oracle.pendingThresholdChange();
        assertEq(newThreshold, 2);
        assertEq(activationTime, block.timestamp + oracle.SIGNER_TIMELOCK());
    }

    function test_QueueRequiredSignatures_RevertsIfZero() public {
        vm.expectRevert(BaseTimelockedOracle.InvalidRequiredSignatures.selector);
        oracle.queueRequiredSignatures(0);
    }

    function test_QueueRequiredSignatures_RevertsIfExceedsSignerCount() public {
        vm.expectRevert(BaseTimelockedOracle.InvalidRequiredSignatures.selector);
        oracle.queueRequiredSignatures(5);
    }

    function test_ActivateRequiredSignatures() public {
        // Add signer2
        oracle.queueAddSigner(signer2);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateSignerChange();

        // Queue threshold change to 2
        oracle.queueRequiredSignatures(2);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());

        vm.expectEmit(false, false, false, true);
        emit RequiredSignaturesUpdated(1, 2);
        oracle.activateRequiredSignatures();

        assertEq(oracle.requiredSignatures(), 2);
    }

    function test_ActivateRequiredSignatures_RevertsBeforeTimelock() public {
        oracle.queueRequiredSignatures(1);

        vm.expectRevert();
        oracle.activateRequiredSignatures();
    }

    function test_CancelRequiredSignatures() public {
        oracle.queueRequiredSignatures(1);

        vm.expectEmit(false, false, false, true);
        emit ThresholdChangeCancelled(1);
        oracle.cancelRequiredSignatures();

        (, uint256 activationTime) = oracle.pendingThresholdChange();
        assertEq(activationTime, 0);
    }

    function test_CancelRequiredSignatures_RevertsIfNoPending() public {
        vm.expectRevert(BaseTimelockedOracle.NoPendingThresholdChange.selector);
        oracle.cancelRequiredSignatures();
    }

    // ============ View Functions ============

    function test_GetSigners() public view {
        address[] memory signers = oracle.getSigners();
        assertEq(signers.length, 1);
        assertEq(signers[0], signer1);
    }

    function test_DomainSeparator_IsStable() public view {
        bytes32 sep1 = oracle.domainSeparator();
        bytes32 sep2 = oracle.domainSeparator();
        assertEq(sep1, sep2);
    }

    // ============ Batch getBaseRates ============

    function test_GetBaseRates_MatchesSingleCalls() public {
        _postAllForecasts(DEFAULT_RATE);

        // Query a mix of exact-match, interpolated, and below-range tenors.
        // (Above-range is covered separately — it now fails closed.)
        uint256[] memory tenors = new uint256[](7);
        tenors[0] = TENOR_7D;      // exact match
        tenors[1] = TENOR_90D;     // exact match
        tenors[2] = TENOR_365D;    // exact match
        tenors[3] = 45 days;       // interpolated between 30d and 60d
        tenors[4] = 120 days;      // interpolated between 90d and 180d
        tenors[5] = 3 days;        // below all buckets
        tenors[6] = 250 days;      // interpolated between 180d and 365d

        (int256[] memory batchRates, bool batchValid) = oracle.getRates(tenors);
        assertTrue(batchValid);
        assertEq(batchRates.length, 7);

        // Each batch result must equal the corresponding single-element call
        for (uint256 i = 0; i < tenors.length; i++) {
            uint256[] memory singleTenor = new uint256[](1);
            singleTenor[0] = tenors[i];
            (int256[] memory singleRates, bool singleValid) = oracle.getRates(singleTenor);
            assertTrue(singleValid);
            assertEq(batchRates[i], singleRates[0]);
        }
    }

    function test_GetBaseRates_InterpolationMatchesSingle() public {
        // Post a curve with distinct rates per tenor to exercise interpolation
        _postTwoForecasts(TENOR_30D, 0.04e18, TENOR_90D, 0.08e18);

        uint256[] memory tenors = new uint256[](3);
        tenors[0] = 45 days;  // between 30d and 60d
        tenors[1] = 75 days;  // between 60d and 90d
        tenors[2] = 60 days;  // exact match

        (int256[] memory batchRates, bool batchValid) = oracle.getRates(tenors);
        assertTrue(batchValid);

        for (uint256 i = 0; i < tenors.length; i++) {
            uint256[] memory singleTenor = new uint256[](1);
            singleTenor[0] = tenors[i];
            (int256[] memory singleRates, ) = oracle.getRates(singleTenor);
            assertEq(batchRates[i], singleRates[0]);
        }
    }

    function test_GetBaseRates_StaleReturnsFalse() public {
        _postAllForecasts(DEFAULT_RATE);

        // Advance past maxAgeSec
        vm.warp(block.timestamp + MAX_AGE_SEC + 1);

        uint256[] memory tenors = new uint256[](2);
        tenors[0] = TENOR_30D;
        tenors[1] = TENOR_90D;

        (int256[] memory rates, bool isValid) = oracle.getRates(tenors);
        assertFalse(isValid);
        assertEq(rates.length, 2);
    }

    function test_GetBaseRates_SingleTenor() public {
        _postAllForecasts(DEFAULT_RATE);

        uint256[] memory tenors = new uint256[](1);
        tenors[0] = TENOR_90D;

        (int256[] memory batchRates, bool batchValid) = oracle.getRates(tenors);
        assertTrue(batchValid);
        assertEq(batchRates.length, 1);

        (int256 singleRate,) = oracle.getRateByTenor(TENOR_90D);
        assertEq(batchRates[0], singleRate);
    }

    function test_GetBaseRates_AllSevenTenorBuckets() public {
        _postAllForecasts(DEFAULT_RATE);

        // Query all 7 exact bucket tenors
        uint256[] memory tenors = new uint256[](7);
        tenors[0] = TENOR_7D;
        tenors[1] = TENOR_14D;
        tenors[2] = TENOR_30D;
        tenors[3] = TENOR_60D;
        tenors[4] = TENOR_90D;
        tenors[5] = TENOR_180D;
        tenors[6] = TENOR_365D;

        (int256[] memory batchRates, bool batchValid) = oracle.getRates(tenors);
        assertTrue(batchValid);

        // _postAllForecasts uses upward-sloping curve: baseRate + i * 0.5%
        for (uint256 i = 0; i < 7; i++) {
            int256 expectedRate = DEFAULT_RATE + int256(i) * 0.005e18;
            assertEq(batchRates[i], expectedRate);
        }
    }

    function test_GetBaseRates_UninitializedForecastsReturnsFalse() public {
        // Tenor buckets are set in setUp but no forecasts posted
        uint256[] memory tenors = new uint256[](2);
        tenors[0] = TENOR_30D;
        tenors[1] = TENOR_90D;

        (int256[] memory rates, bool isValid) = oracle.getRates(tenors);
        assertFalse(isValid);
        assertEq(rates.length, 2);
    }

    function test_GetBaseRates_DuplicateTenors() public {
        _postAllForecasts(DEFAULT_RATE);

        // Query with duplicate tenors
        uint256[] memory tenors = new uint256[](4);
        tenors[0] = TENOR_30D;
        tenors[1] = TENOR_30D;
        tenors[2] = TENOR_90D;
        tenors[3] = TENOR_30D;

        (int256[] memory batchRates, bool batchValid) = oracle.getRates(tenors);
        assertTrue(batchValid);

        // All duplicates should return the same rate
        (int256 singleRate, ) = oracle.getRateByTenor(TENOR_30D);
        assertEq(batchRates[0], singleRate);
        assertEq(batchRates[1], singleRate);
        assertEq(batchRates[3], singleRate);

        (int256 singleRate90, ) = oracle.getRateByTenor(TENOR_90D);
        assertEq(batchRates[2], singleRate90);
    }

    function test_GetBaseRates_TenorBelowFirstBucket() public {
        _postAllForecasts(DEFAULT_RATE);

        // Query with tenor below smallest bucket (7 days)
        uint256[] memory tenors = new uint256[](1);
        tenors[0] = 1 days;

        (int256[] memory batchRates, bool batchValid) = oracle.getRates(tenors);
        assertTrue(batchValid);

        // Should match single call — extrapolates to first bucket rate
        (int256 singleRate, ) = oracle.getRateByTenor(1 days);
        assertEq(batchRates[0], singleRate);
    }

    function test_GetBaseRates_TenorAboveLastBucket() public {
        _postAllForecasts(DEFAULT_RATE);

        // A tenor above the largest bucket (365 days) has no posted data — the
        // batch fails closed rather than flat-extrapolating the last bucket rate.
        uint256[] memory tenors = new uint256[](1);
        tenors[0] = 500 days;

        (int256[] memory batchRates, bool batchValid) = oracle.getRates(tenors);
        assertFalse(batchValid);
        assertEq(batchRates[0], 0);

        // Single-tenor surface fails closed identically.
        (int256 singleRate, bool singleValid) = oracle.getRateByTenor(500 days);
        assertFalse(singleValid);
        assertEq(singleRate, 0);
    }

    function test_GetBaseRates_OneOverlongTenorPoisonsBatch() public {
        _postAllForecasts(DEFAULT_RATE);

        // A single over-long tenor invalidates the whole batch — same semantics
        // as the existing staleness / bounds checks.
        uint256[] memory tenors = new uint256[](3);
        tenors[0] = TENOR_7D;      // in range
        tenors[1] = TENOR_365D;    // exact longest bucket — in range
        tenors[2] = TENOR_365D + 1; // one second past the longest bucket

        (, bool batchValid) = oracle.getRates(tenors);
        assertFalse(batchValid);
    }

    function test_GetBaseRates_ProductionScale52Tenors() public {
        _postAllForecasts(DEFAULT_RATE);

        // Simulate production: 365-day term, 7-day bucket interval, 52 active buckets
        // Each bucket has a different remaining tenor
        uint256[] memory tenors = new uint256[](52);
        for (uint256 i = 0; i < 52; i++) {
            // Remaining tenors from 7 days to 364 days (7-day increments)
            tenors[i] = (i + 1) * 7 days;
        }

        (int256[] memory batchRates, bool batchValid) = oracle.getRates(tenors);
        assertTrue(batchValid);
        assertEq(batchRates.length, 52);

        // Verify each batch result matches its single-element call
        for (uint256 i = 0; i < 52; i++) {
            uint256[] memory singleTenor = new uint256[](1);
            singleTenor[0] = tenors[i];
            (int256[] memory singleRates, ) = oracle.getRates(singleTenor);
            assertEq(batchRates[i], singleRates[0], string.concat("Mismatch at index ", vm.toString(i)));
        }
    }

    function test_GetBaseRates_FuzzBatchVsSingle(uint8 tenorCount, uint256 seed) public {
        _postAllForecasts(DEFAULT_RATE);

        // Bound tenor count to 1-100
        uint256 count = bound(tenorCount, 1, 100);

        uint256[] memory tenors = new uint256[](count);
        for (uint256 i = 0; i < count; i++) {
            // Random tenors between 1 day and the longest bucket (365 days).
            // Above the longest bucket the oracle fails closed (covered elsewhere).
            tenors[i] = bound(uint256(keccak256(abi.encode(seed, i))), 1 days, TENOR_365D);
        }

        (int256[] memory batchRates, bool batchValid) = oracle.getRates(tenors);
        assertTrue(batchValid);
        assertEq(batchRates.length, count);

        for (uint256 i = 0; i < count; i++) {
            uint256[] memory singleTenor = new uint256[](1);
            singleTenor[0] = tenors[i];
            (int256[] memory singleRates, ) = oracle.getRates(singleTenor);
            assertEq(batchRates[i], singleRates[0]);
        }
    }

    function test_GetBaseRates_EmptyTenorArray() public {
        _postAllForecasts(DEFAULT_RATE);

        // Query with empty array
        uint256[] memory tenors = new uint256[](0);

        (int256[] memory batchRates, bool batchValid) = oracle.getRates(tenors);
        assertTrue(batchValid);
        assertEq(batchRates.length, 0);
    }

    // ============ Constructor: Additional Validation ============

    function test_Constructor_RevertsIfMaxRateChangeZero() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        vm.expectRevert(
            BaseTimelockedOracle.InvalidMaxRateChange.selector
        );
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, 0,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 1, true
        );
    }

    function test_Constructor_RevertsIfMinUpdateIntervalZero() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        vm.expectRevert(
            BaseTimelockedOracle.InvalidMinUpdateInterval.selector
        );
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, 0,
            _defaultTenorBuckets(), signers, 1, true
        );
    }

    function test_Constructor_RevertsIfAbsoluteBoundsInvalid() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        // absoluteMax <= absoluteMin
        vm.expectRevert(BaseTimelockedOracle.InvalidBounds.selector);
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND, 0, 0, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 1, true
        );
    }

    function test_Constructor_RevertsIfMutableBoundsExceedAbsolute() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        // maxRateBoundWad (0.50e18) exceeds absoluteMax (0.10e18)
        vm.expectRevert(
            BaseTimelockedOracle.BoundsExceedAbsoluteLimits.selector
        );
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND, 0.10e18, -1e18, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 1, true
        );
    }

    function test_Constructor_RevertsIfDuplicateSigners() public {
        address[] memory signers = new address[](3);
        signers[0] = signer1;
        signers[1] = signer1; // duplicate
        signers[2] = signer2;
        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.SignerAlreadyAuthorized.selector, signer1)
        );
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 3, true
        );
    }

    function test_Constructor_RevertsIfEmptyTenorBuckets() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        uint256[] memory emptyBuckets = new uint256[](0);
        vm.expectRevert(BaseTimelockedOracle.EmptyArray.selector);
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            emptyBuckets, signers, 1, true
        );
    }

    function test_Constructor_RevertsIfTenorBucketsNotSorted() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        uint256[] memory unsorted = new uint256[](3);
        unsorted[0] = 90 days;
        unsorted[1] = 30 days;
        unsorted[2] = 365 days;
        vm.expectRevert(
            BaseTimelockedOracle.TenorBucketsNotSorted.selector
        );
        new FixedRatePricingOracle(
            "test", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            unsorted, signers, 1, true
        );
    }

    // ============ Update Cooldown ============

    function test_PostForecasts_RevertsIfUpdateTooFrequent() public {
        // Deploy oracle with cooldown
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        FixedRatePricingOracle cooldownOracle = new FixedRatePricingOracle(
            "cooldown", MAX_AGE_SEC, MAX_RATE_CHANGE, MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, 4 hours,
            _singleTenorBucket(TENOR_90D), signers, 1, true
        );

        // First post
        uint256[] memory tenors = new uint256[](1);
        int256[] memory rates = new int256[](1);
        int256[] memory lowers = new int256[](1);
        int256[] memory uppers = new int256[](1);
        uint256[] memory devs = new uint256[](1);
        tenors[0] = TENOR_90D;
        rates[0] = 0.05e18;
        lowers[0] = 0.045e18;
        uppers[0] = 0.055e18;
        devs[0] = 0.003e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 structHash = keccak256(abi.encode(
            cooldownOracle.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        bytes32 digest = keccak256(abi.encodePacked(
            "\x19\x01", cooldownOracle.domainSeparator(), structHash
        ));
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);
        cooldownOracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);

        // Second post too soon — should revert
        rates[0] = 0.06e18;
        lowers[0] = 0.055e18;
        uppers[0] = 0.065e18;
        structHash = keccak256(abi.encode(
            cooldownOracle.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        digest = keccak256(abi.encodePacked(
            "\x19\x01", cooldownOracle.domainSeparator(), structHash
        ));
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(
                BaseTimelockedOracle.UpdateTooFrequent.selector,
                block.timestamp, 4 hours
            )
        );
        cooldownOracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    function test_PostForecasts_AllowsUpdateAfterCooldown() public {
        // Deploy oracle with cooldown
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        FixedRatePricingOracle cooldownOracle = new FixedRatePricingOracle(
            "cooldown", MAX_AGE_SEC, MAX_RATE_CHANGE, MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, 4 hours,
            _singleTenorBucket(TENOR_90D), signers, 1, true
        );

        // First post
        uint256[] memory tenors = new uint256[](1);
        int256[] memory rates = new int256[](1);
        int256[] memory lowers = new int256[](1);
        int256[] memory uppers = new int256[](1);
        uint256[] memory devs = new uint256[](1);
        tenors[0] = TENOR_90D;
        rates[0] = 0.05e18;
        lowers[0] = 0.045e18;
        uppers[0] = 0.055e18;
        devs[0] = 0.003e18;

        // Absolute timestamps (not block.timestamp arithmetic) — this test warps, and under
        // via-IR TIMESTAMP reads can be rematerialized across vm.warp (see _signAndPost note).
        uint256 t0 = 1_700_000_000;
        vm.warp(t0);
        uint256 deadline = t0 + DEADLINE_OFFSET;
        uint256 observedAt = t0;
        bytes32 structHash = keccak256(abi.encode(
            cooldownOracle.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        bytes32 digest = keccak256(abi.encodePacked(
            "\x19\x01", cooldownOracle.domainSeparator(), structHash
        ));
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);
        cooldownOracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);

        // Advance past cooldown
        vm.warp(t0 + 4 hours);

        // Second post should succeed — fresh observation, one cooldown later
        rates[0] = 0.06e18;
        lowers[0] = 0.055e18;
        uppers[0] = 0.065e18;
        observedAt = t0 + 4 hours;
        deadline = t0 + 4 hours + DEADLINE_OFFSET;
        structHash = keccak256(abi.encode(
            cooldownOracle.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        digest = keccak256(abi.encodePacked(
            "\x19\x01", cooldownOracle.domainSeparator(), structHash
        ));
        sigs[0] = _signDigest(digest, SIGNER1_PK);
        cooldownOracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);

        assertEq(cooldownOracle.forecastNonce(), 2);
    }

    /// @dev Signs and posts a single-bucket forecast to an arbitrary oracle instance.
    function _postSingleBucketTo(FixedRatePricingOracle target, uint256 tenor, int256 rate) internal {
        uint256[] memory tenors = new uint256[](1);
        int256[] memory rates = new int256[](1);
        int256[] memory lowers = new int256[](1);
        int256[] memory uppers = new int256[](1);
        uint256[] memory devs = new uint256[](1);
        tenors[0] = tenor;
        rates[0] = rate;
        lowers[0] = rate - 0.005e18;
        uppers[0] = rate + 0.005e18;
        devs[0] = 0.003e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 structHash = keccak256(abi.encode(
            target.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", target.domainSeparator(), structHash));
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);
        target.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    /// @dev Audit L-20: activating a tenor-bucket change must start a fresh posting
    ///      window so signers can post the new set immediately. Without the reset,
    ///      a post for the old set shortly before activation gates the first post
    ///      for the new set behind minUpdateIntervalSec, causing an oracle outage.
    function test_ActivateTenorBucketsChange_AllowsImmediatePostForNewSet() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        FixedRatePricingOracle cooldownOracle = new FixedRatePricingOracle(
            "cooldown", MAX_AGE_SEC, MAX_RATE_CHANGE, MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, 4 hours,
            _singleTenorBucket(TENOR_90D), signers, 1, true
        );

        // Post a rate for the old bucket set.
        _postSingleBucketTo(cooldownOracle, TENOR_90D, 0.05e18);

        // Queue a tenor-bucket change to a brand-new set.
        cooldownOracle.setTenorBuckets(_singleTenorBucket(TENOR_30D));

        // Wait out the activation timelock.
        vm.warp(block.timestamp + cooldownOracle.SIGNER_TIMELOCK());

        // Signers keep the oracle live by posting the OLD set right before activation.
        _postSingleBucketTo(cooldownOracle, TENOR_90D, 0.05e18);

        // Owner activates the bucket change immediately after that post.
        cooldownOracle.activateTenorBucketsChange();

        // The first post for the NEW set must succeed without waiting out the 4h cadence. It
        // must be observed after the pre-activation post (highestObservedAt survives the reset).
        vm.warp(vm.getBlockTimestamp() + 1);
        _postSingleBucketTo(cooldownOracle, TENOR_30D, 0.05e18);

        (int256 rate, bool isValid) = cooldownOracle.getRateByTenor(TENOR_30D);
        assertTrue(isValid);
        assertEq(rate, 0.05e18);

        // Cadence re-arms: a second immediate post is still rejected. Build and
        // sign the post inline so vm.expectRevert directly precedes the
        // reverting external call (the view calls used to assemble the digest
        // must not sit between the cheatcode and postForecasts).
        uint256[] memory tenors = new uint256[](1);
        int256[] memory rates = new int256[](1);
        int256[] memory lowers = new int256[](1);
        int256[] memory uppers = new int256[](1);
        uint256[] memory devs = new uint256[](1);
        tenors[0] = TENOR_30D;
        rates[0] = 0.06e18;
        lowers[0] = 0.055e18;
        uppers[0] = 0.065e18;
        devs[0] = 0.003e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 structHash = keccak256(abi.encode(
            cooldownOracle.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", cooldownOracle.domainSeparator(), structHash));
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(
                BaseTimelockedOracle.UpdateTooFrequent.selector,
                block.timestamp, 4 hours
            )
        );
        cooldownOracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    // ============ ChangeAlreadyPending Guards ============

    function test_QueueAddSigner_RevertsIfChangeAlreadyPending() public {
        oracle.queueAddSigner(signer2);

        vm.expectRevert(BaseTimelockedOracle.ChangeAlreadyPending.selector);
        oracle.queueAddSigner(signer3);
    }

    function test_QueueRemoveSigner_RevertsIfChangeAlreadyPending() public {
        // Add signer2 first
        oracle.queueAddSigner(signer2);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateSignerChange();

        // Queue removal of signer1
        oracle.queueRemoveSigner(signer1);

        // Second queue should revert
        vm.expectRevert(BaseTimelockedOracle.ChangeAlreadyPending.selector);
        oracle.queueRemoveSigner(signer2);
    }

    function test_QueueRequiredSignatures_RevertsIfChangeAlreadyPending() public {
        oracle.queueRequiredSignatures(1);

        vm.expectRevert(BaseTimelockedOracle.ChangeAlreadyPending.selector);
        oracle.queueRequiredSignatures(1);
    }

    function test_QueueMaxAgeChange_RevertsIfChangeAlreadyPending() public {
        oracle.queueMaxAgeChange(3600);

        vm.expectRevert(BaseTimelockedOracle.ChangeAlreadyPending.selector);
        oracle.queueMaxAgeChange(7200);
    }

    function test_QueueMaxRateChangeChange_RevertsIfChangeAlreadyPending() public {
        oracle.queueMaxRateChangeChange(0.05e18);

        vm.expectRevert(BaseTimelockedOracle.ChangeAlreadyPending.selector);
        oracle.queueMaxRateChangeChange(0.10e18);
    }

    function test_QueueRateBoundsChange_RevertsIfChangeAlreadyPending() public {
        oracle.queueRateBoundsChange(-0.05e18, 1e18);

        vm.expectRevert(BaseTimelockedOracle.ChangeAlreadyPending.selector);
        oracle.queueRateBoundsChange(-0.10e18, 1.5e18);
    }

    function test_QueueMinUpdateIntervalChange_RevertsIfChangeAlreadyPending() public {
        oracle.queueMinUpdateIntervalChange(3600);

        vm.expectRevert(BaseTimelockedOracle.ChangeAlreadyPending.selector);
        oracle.queueMinUpdateIntervalChange(7200);
    }

    function test_SetTenorBuckets_RevertsIfChangeAlreadyPending() public {
        uint256[] memory newTenors = new uint256[](3);
        newTenors[0] = 30 days;
        newTenors[1] = 90 days;
        newTenors[2] = 365 days;
        oracle.setTenorBuckets(newTenors); // queues

        uint256[] memory otherTenors = new uint256[](2);
        otherTenors[0] = 30 days;
        otherTenors[1] = 90 days;
        vm.expectRevert(BaseTimelockedOracle.ChangeAlreadyPending.selector);
        oracle.setTenorBuckets(otherTenors);
    }

    // ============ Cancel-Then-Requeue Flow ============

    function test_CancelThenRequeueMaxAgeChange() public {
        oracle.queueMaxAgeChange(3600);
        oracle.cancelMaxAgeChange();

        // Can queue again after cancelling
        oracle.queueMaxAgeChange(7200);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateMaxAgeChange();

        assertEq(oracle.maxAgeSec(), 7200);
    }

    // ============ Timelocked Tenor Buckets ============

    function test_SetTenorBuckets_AlwaysQueuesTimelock() public {
        // Even on a fresh oracle, setTenorBuckets always queues
        uint256[] memory newTenors = new uint256[](3);
        newTenors[0] = 30 days;
        newTenors[1] = 90 days;
        newTenors[2] = 365 days;

        oracle.setTenorBuckets(newTenors);
        assertEq(oracle.tenorBucketCount(), 7); // unchanged until activated

        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateTenorBucketsChange();
        assertEq(oracle.tenorBucketCount(), 3);
    }

    function test_CancelTenorBucketsChange() public {
        uint256[] memory newTenors = new uint256[](3);
        newTenors[0] = 30 days;
        newTenors[1] = 90 days;
        newTenors[2] = 365 days;

        oracle.setTenorBuckets(newTenors); // queues
        oracle.cancelTenorBucketsChange();

        (, uint256 activationTime) = oracle.pendingTenorBucketsChange();
        assertEq(activationTime, 0);
        assertEq(oracle.tenorBucketCount(), 7); // unchanged
    }

    function test_CancelTenorBucketsChange_RevertsIfNoPending() public {
        vm.expectRevert(BaseTimelockedOracle.NoPendingTenorBucketsChange.selector);
        oracle.cancelTenorBucketsChange();
    }

    function test_ActivateTenorBucketsChange_RevertsBeforeTimelock() public {
        uint256[] memory newTenors = new uint256[](3);
        newTenors[0] = 30 days;
        newTenors[1] = 90 days;
        newTenors[2] = 365 days;

        oracle.setTenorBuckets(newTenors);
        vm.expectRevert();
        oracle.activateTenorBucketsChange();
    }

    function test_ActivateTenorBucketsChange_RevertsIfNoPending() public {
        vm.expectRevert(BaseTimelockedOracle.NoPendingTenorBucketsChange.selector);
        oracle.activateTenorBucketsChange();
    }

    // ============ Audit I-11: no-op tenor bucket updates rejected ============

    /// @dev Activating a tenor-bucket change wipes forecast history and zeroes
    ///      `lastObservedAt`, so the next post is a first post that skips both the
    ///      `maxRateChangeWad` and `minUpdateIntervalSec` continuity checks. A no-op
    ///      update must therefore be rejected — otherwise governance could reach that
    ///      reset without changing the bucket set at all.
    function test_SetTenorBuckets_RevertsIfIdenticalToActiveSet() public {
        vm.expectRevert(BaseTimelockedOracle.TenorBucketsUnchanged.selector);
        oracle.setTenorBuckets(_defaultTenorBuckets());
    }

    /// @dev The comparison tracks the *active* set, not the constructor set: after a
    ///      genuine change activates, re-queuing the now-active set is the no-op.
    function test_SetTenorBuckets_RevertsIfIdenticalToActiveSetAfterAChange() public {
        uint256[] memory newTenors = new uint256[](3);
        newTenors[0] = 30 days;
        newTenors[1] = 90 days;
        newTenors[2] = 365 days;

        oracle.setTenorBuckets(newTenors);
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateTenorBucketsChange();
        assertEq(oracle.tenorBucketCount(), 3);

        // Re-queuing the set that is now active is the no-op and must be rejected...
        vm.expectRevert(BaseTimelockedOracle.TenorBucketsUnchanged.selector);
        oracle.setTenorBuckets(newTenors);

        // ...while the original 7-tenor set is once again a genuine change.
        oracle.setTenorBuckets(_defaultTenorBuckets());
        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateTenorBucketsChange();
        assertEq(oracle.tenorBucketCount(), 7);
    }

    /// @dev Element-wise, not length-only: a same-length set differing in one element is a
    ///      genuine change and must still complete queue -> timelock -> activate.
    function test_SetTenorBuckets_AllowsSameLengthDifferentElements() public {
        uint256[] memory nearlyIdentical = _defaultTenorBuckets();
        nearlyIdentical[6] = 400 days; // only the last bucket moves; length stays 7

        oracle.setTenorBuckets(nearlyIdentical);
        (uint256[] memory queued, uint256 activationTime) = oracle.pendingTenorBucketsChange();
        assertEq(queued.length, 7);
        assertEq(queued[6], 400 days);
        assertEq(activationTime, block.timestamp + oracle.SIGNER_TIMELOCK());
        assertEq(oracle.tenorBucketCount(), 7); // not yet installed

        vm.warp(block.timestamp + oracle.SIGNER_TIMELOCK());
        oracle.activateTenorBucketsChange();

        assertEq(oracle.tenorBucketCount(), 7);
        assertEq(oracle.tenorBuckets(6), 400 days);
        (, uint256 clearedActivationTime) = oracle.pendingTenorBucketsChange();
        assertEq(clearedActivationTime, 0);
    }

    /// @dev Regression for the I-11 attack shape: the no-op reset was a way to strip the
    ///      `maxRateChangeWad` breaker from the *unchanged* bucket set. With the queue-time
    ///      gate the reset is unreachable, so the breaker still bites.
    function test_SetTenorBuckets_NoOpCannotClearRateChangeBreaker() public {
        _postAllForecasts(0.05e18);
        vm.warp(block.timestamp + MIN_UPDATE_INTERVAL);

        // The reset path is closed for an unchanged bucket set.
        vm.expectRevert(BaseTimelockedOracle.TenorBucketsUnchanged.selector);
        oracle.setTenorBuckets(_defaultTenorBuckets());

        // So the breaker still applies: 5% -> 15% is a 10% jump against a 2% cap.
        (
            uint256[] memory tenors,
            int256[] memory rates,
            int256[] memory lowers,
            int256[] memory uppers,
            uint256[] memory devs
        ) = _buildDefaultCurve();
        rates[0] = 0.15e18;
        lowers[0] = 0.145e18;
        uppers[0] = 0.155e18;

        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 digest = _computeDigest(
            tenors, rates, lowers, uppers, devs, oracle.forecastNonce(), deadline, observedAt
        );
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);

        vm.expectRevert(
            abi.encodeWithSelector(
                BaseTimelockedOracle.RateChangeTooLarge.selector,
                TENOR_7D, int256(0.05e18), int256(0.15e18), uint256(0.10e18)
            )
        );
        oracle.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    // ============ Stale Rate-Change Circuit Breaker Skip ============

    /// @dev After a tenor bucket round-trip (remove then re-add), the old stale forecast
    ///      should NOT block a fresh post via the rate-change circuit breaker.
    function test_PostForecasts_SkipsRateChangeCheckForStaleData() public {
        // Use explicit absolute timestamps to avoid vm.warp caching issues
        uint256 t0 = block.timestamp;

        // 1. Post initial forecasts at 5%
        _postAllForecasts(0.05e18);

        // 2. Queue new buckets that drop some tenors
        uint256[] memory smallBuckets = new uint256[](2);
        smallBuckets[0] = TENOR_30D;
        smallBuckets[1] = TENOR_90D;
        oracle.setTenorBuckets(smallBuckets);

        // 3. Wait for timelock, activate
        uint256 t1 = t0 + 3 days + 1;
        vm.warp(t1);
        oracle.activateTenorBucketsChange();

        // 4. Post forecasts for the smaller bucket set
        uint256[] memory tenors = new uint256[](2);
        tenors[0] = TENOR_30D;
        tenors[1] = TENOR_90D;
        int256[] memory rates = new int256[](2);
        rates[0] = 0.05e18;
        rates[1] = 0.05e18;
        int256[] memory lowers = new int256[](2);
        lowers[0] = 0.04e18;
        lowers[1] = 0.04e18;
        int256[] memory uppers = new int256[](2);
        uppers[0] = 0.06e18;
        uppers[1] = 0.06e18;
        uint256[] memory devs = new uint256[](2);
        devs[0] = 0.005e18;
        devs[1] = 0.005e18;
        _signAndPost(tenors, rates, lowers, uppers, devs);

        // 5. Queue the original 7-tenor bucket set back (round-trip)
        oracle.setTenorBuckets(_defaultTenorBuckets());

        // 6. Wait for second timelock, activate
        uint256 t2 = t1 + 3 days + 1;
        vm.warp(t2);
        oracle.activateTenorBucketsChange();

        // 7. Now the old forecasts for TENOR_7D, TENOR_14D, etc. are stale (6+ days old).
        //    Post a fresh forecast at 15% — a 10% jump from the stale 5%.
        //    This exceeds MAX_RATE_CHANGE (2%), but should succeed because the old data is stale.
        int256 newRate = 0.15e18;
        _postAllForecasts(newRate);

        // Verify the new rate is stored and valid
        // _postAllForecasts builds a sloped curve: baseRate + i * 0.005e18
        // TENOR_7D is index 0, so its rate equals newRate exactly
        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_7D);
        assertTrue(isValid);
        assertEq(rate, newRate);
    }

    // ============ getRates batch ============

    /// @dev Deploys a fresh oracle with an arbitrary set of tenor buckets (same signer/params).
    function _deployOracleWithBuckets(uint256[] memory buckets) internal returns (FixedRatePricingOracle) {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        return new FixedRatePricingOracle(
            "Test Oracle",
            MAX_AGE_SEC,
            MAX_RATE_CHANGE,
            MAX_RATE_BOUND,
            MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE,
            ABSOLUTE_MIN_RATE,
            MIN_UPDATE_INTERVAL,
            buckets,
            signers,
            1,
            true
        );
    }

    /// @dev Posts forecasts to an arbitrary oracle instance (mirrors _signAndPost but takes a target).
    function _signAndPostToOracle(
        FixedRatePricingOracle target,
        uint256[] memory tenors,
        int256[] memory rates
    ) internal {
        int256[] memory lowers = new int256[](tenors.length);
        int256[] memory uppers = new int256[](tenors.length);
        uint256[] memory devs = new uint256[](tenors.length);
        for (uint256 i = 0; i < tenors.length; i++) {
            lowers[i] = rates[i] - 0.005e18;
            uppers[i] = rates[i] + 0.005e18;
            devs[i] = 0.003e18;
        }
        uint256 deadline = block.timestamp + DEADLINE_OFFSET;
        uint256 observedAt = block.timestamp;
        bytes32 structHash = keccak256(abi.encode(
            target.FORECAST_UPDATE_TYPEHASH(),
            deadline,
            observedAt,
            keccak256(abi.encodePacked(tenors)),
            keccak256(abi.encodePacked(rates)),
            keccak256(abi.encodePacked(lowers)),
            keccak256(abi.encodePacked(uppers)),
            keccak256(abi.encodePacked(devs))
        ));
        bytes32 digest = keccak256(abi.encodePacked(
            "\x19\x01",
            target.domainSeparator(),
            structHash
        ));
        bytes[] memory sigs = new bytes[](1);
        sigs[0] = _signDigest(digest, SIGNER1_PK);
        target.postForecasts(tenors, rates, lowers, uppers, devs, observedAt, deadline, sigs);
    }

    /// @notice Interpolated rates between two monotone endpoints must not overshoot either endpoint.
    /// @dev Linear interpolation between adjacent posted buckets stays within their bounds,
    ///      and the midpoint equals the average of the two endpoint rates.
    function test_GetRates_MonotonicityBetweenEndpoints() public {
        _postTwoForecasts(TENOR_60D, 0.04e18, TENOR_90D, 0.08e18);

        uint256[] memory tenors = new uint256[](5);
        tenors[0] = 63 days;
        tenors[1] = 67 days;
        tenors[2] = 75 days;
        tenors[3] = 83 days;
        tenors[4] = 87 days;

        (int256[] memory rates, bool isValid) = oracle.getRates(tenors);
        assertTrue(isValid);

        for (uint256 i = 0; i < 5; i++) {
            assertGe(rates[i], 0.04e18, "Rate must not drop below lower endpoint");
            assertLe(rates[i], 0.08e18, "Rate must not exceed upper endpoint");
        }

        // At t=0.5 (75D), with both tangents=0, rate = average of endpoints
        assertEq(rates[2], 0.06e18, "Midpoint rate must equal average of endpoints");
    }

    /// @notice Three-bucket monotone curve: bucket rates returned exactly, interior rate
    ///         within bounds.
    function test_GetRates_ThreeBucketCurve() public {
        uint256[] memory buckets = new uint256[](3);
        buckets[0] = TENOR_30D;
        buckets[1] = TENOR_60D;
        buckets[2] = TENOR_90D;

        FixedRatePricingOracle oracle3 = _deployOracleWithBuckets(buckets);

        uint256[] memory tenors = new uint256[](3);
        tenors[0] = TENOR_30D;
        tenors[1] = TENOR_60D;
        tenors[2] = TENOR_90D;

        int256[] memory rates = new int256[](3);
        rates[0] = 0.04e18;
        rates[1] = 0.06e18;
        rates[2] = 0.08e18;

        _signAndPostToOracle(oracle3, tenors, rates);

        uint256[] memory queryTenors = new uint256[](4);
        queryTenors[0] = TENOR_30D;
        queryTenors[1] = TENOR_60D;
        queryTenors[2] = TENOR_90D;
        queryTenors[3] = 45 days; // midpoint of first segment

        (int256[] memory retRates, bool isValid) = oracle3.getRates(queryTenors);
        assertTrue(isValid);

        // Exact bucket matches return the posted rates
        assertEq(retRates[0], 0.04e18);
        assertEq(retRates[1], 0.06e18);
        assertEq(retRates[2], 0.08e18);

        // Interior point must be within the segment's rate range
        assertGe(retRates[3], 0.04e18);
        assertLe(retRates[3], 0.06e18);
    }

    /// @notice With exactly two tenor buckets, getRates returns linear interpolation.
    function test_GetRates_TwoBucketCurveIsLinear() public {
        uint256[] memory buckets = new uint256[](2);
        buckets[0] = TENOR_60D;
        buckets[1] = TENOR_90D;

        FixedRatePricingOracle oracle2 = _deployOracleWithBuckets(buckets);

        uint256[] memory tenors = new uint256[](2);
        tenors[0] = TENOR_60D;
        tenors[1] = TENOR_90D;

        int256[] memory rates = new int256[](2);
        rates[0] = 0.04e18;
        rates[1] = 0.08e18;

        _signAndPostToOracle(oracle2, tenors, rates);

        // Query at 25%, 50%, 75% of the segment
        uint256[] memory queryTenors = new uint256[](3);
        queryTenors[0] = 67.5 days; // t=0.25
        queryTenors[1] = 75 days;   // t=0.50
        queryTenors[2] = 82.5 days; // t=0.75

        (int256[] memory retRates, bool isValid) = oracle2.getRates(queryTenors);
        assertTrue(isValid);

        // Tolerance of 1 wei accounts for integer division rounding in the WAD arithmetic.
        assertApproxEqAbs(retRates[0], 0.05e18, 1, "25% point must match linear interpolation");
        assertApproxEqAbs(retRates[1], 0.06e18, 1, "50% point must match linear interpolation");
        assertApproxEqAbs(retRates[2], 0.07e18, 1, "75% point must match linear interpolation");
    }

    /// @notice Below the shortest bucket rates clamp to the first bucket. Above the
    ///         longest bucket the oracle fails closed — there is no posted data to
    ///         extrapolate from.
    function test_GetRates_ClampsBelowAndFailsClosedAbove() public {
        // _postAllForecasts(0.05e18) produces TENOR_7D=0.05e18 through TENOR_365D=0.08e18
        _postAllForecasts(0.05e18);

        // Below the shortest bucket: clamp to the first bucket rate.
        uint256[] memory below = new uint256[](1);
        below[0] = 1 days;
        (int256[] memory belowRates, bool belowValid) = oracle.getRates(below);
        assertTrue(belowValid);
        assertEq(belowRates[0], 0.05e18, "Rate below first bucket must clamp to first bucket rate");

        // Above the longest bucket: fail closed instead of clamping.
        uint256[] memory above = new uint256[](1);
        above[0] = 400 days;
        (, bool aboveValid) = oracle.getRates(above);
        assertFalse(aboveValid, "Rate above last bucket must fail closed");
    }

    // ============ Pause / Unpause ============

    event Paused();
    event Unpaused();
    event RevokePausabilityQueued(uint256 activationTime);
    event RevokePausabilityCancelled();
    event PausabilityRevoked();

    function test_Pause_ReturnsInvalidRates() public {
        _postSingleForecast(TENOR_90D, 0.05e18);

        // Rates valid before pause
        (, bool validBefore) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(validBefore);

        oracle.pause();

        // Rates invalid while paused
        (int256 rate, bool validAfter) = oracle.getRateByTenor(TENOR_90D);
        assertFalse(validAfter);
        assertEq(rate, 0);
    }

    function test_Pause_BatchRatesAlsoInvalid() public {
        _postAllForecasts(0.05e18);
        oracle.pause();

        uint256[] memory tenors = new uint256[](2);
        tenors[0] = TENOR_7D;
        tenors[1] = TENOR_90D;
        (int256[] memory rates, bool isValid) = oracle.getRates(tenors);
        assertFalse(isValid);
        assertEq(rates[0], 0);
        assertEq(rates[1], 0);
    }

    function test_Unpause_RestoresValidRates() public {
        _postSingleForecast(TENOR_90D, 0.05e18);
        oracle.pause();
        oracle.unpause();

        (int256 rate, bool isValid) = oracle.getRateByTenor(TENOR_90D);
        assertTrue(isValid);
        assertEq(rate, 0.05e18);
    }

    function test_Pause_EmitsEvent() public {
        vm.expectEmit(true, true, true, true);
        emit Paused();
        oracle.pause();
    }

    function test_Unpause_EmitsEvent() public {
        oracle.pause();
        vm.expectEmit(true, true, true, true);
        emit Unpaused();
        oracle.unpause();
    }

    function test_Pause_RevertsIfAlreadyPaused() public {
        oracle.pause();
        vm.expectRevert(BaseTimelockedOracle.AlreadyPaused.selector);
        oracle.pause();
    }

    function test_Unpause_RevertsIfNotPaused() public {
        vm.expectRevert(BaseTimelockedOracle.NotPaused.selector);
        oracle.unpause();
    }

    function test_Pause_RevertsForNonOwner() public {
        vm.prank(nonOwner);
        vm.expectRevert();
        oracle.pause();
    }

    function test_Unpause_RevertsForNonOwner() public {
        oracle.pause();
        vm.prank(nonOwner);
        vm.expectRevert();
        oracle.unpause();
    }

    // ============ isPausable / Revoke Pausability ============

    function test_IsPausable_DefaultTrue() public view {
        assertTrue(oracle.isPausable());
    }

    function test_Pause_RevertsIfNotPausable() public {
        // Deploy with isPausable = false
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        FixedRatePricingOracle nonPausableOracle = new FixedRatePricingOracle(
            "non-pausable", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 1, false
        );

        vm.expectRevert(BaseTimelockedOracle.NotPausable.selector);
        nonPausableOracle.pause();
    }

    function test_RevokePausability_FullTimelockFlow() public {
        // Queue
        vm.expectEmit(true, true, true, true);
        emit RevokePausabilityQueued(block.timestamp + 3 days);
        oracle.queueRevokePausability();

        // Cannot activate before timelock
        vm.expectRevert(
            abi.encodeWithSelector(BaseTimelockedOracle.TimelockNotElapsed.selector, block.timestamp + 3 days)
        );
        oracle.activateRevokePausability();

        // Advance past timelock
        vm.warp(block.timestamp + 3 days);

        // Activate
        vm.expectEmit(true, true, true, true);
        emit PausabilityRevoked();
        oracle.activateRevokePausability();

        // Verify state
        assertFalse(oracle.isPausable());
        assertFalse(oracle.isPaused());

        // Pausing now reverts
        vm.expectRevert(BaseTimelockedOracle.NotPausable.selector);
        oracle.pause();
    }

    function test_RevokePausability_AlsoUnpausesIfPaused() public {
        oracle.pause();
        assertTrue(oracle.isPaused());

        oracle.queueRevokePausability();
        vm.warp(block.timestamp + 3 days);
        oracle.activateRevokePausability();

        // Both flags cleared
        assertFalse(oracle.isPausable());
        assertFalse(oracle.isPaused());
    }

    function test_RevokePausability_CancelFlow() public {
        oracle.queueRevokePausability();

        vm.expectEmit(true, true, true, true);
        emit RevokePausabilityCancelled();
        oracle.cancelRevokePausability();

        // Can still pause after cancel
        oracle.pause();
        assertTrue(oracle.isPaused());
    }

    function test_RevokePausability_RevertsIfNotPausable() public {
        address[] memory signers = new address[](1);
        signers[0] = signer1;
        FixedRatePricingOracle nonPausableOracle = new FixedRatePricingOracle(
            "non-pausable", MAX_AGE_SEC, MAX_RATE_CHANGE,
            MAX_RATE_BOUND, MIN_RATE_BOUND,
            ABSOLUTE_MAX_RATE, ABSOLUTE_MIN_RATE, MIN_UPDATE_INTERVAL,
            _defaultTenorBuckets(), signers, 1, false
        );

        vm.expectRevert(BaseTimelockedOracle.NotPausable.selector);
        nonPausableOracle.queueRevokePausability();
    }

    function test_RevokePausability_RevertsIfNoPending() public {
        vm.expectRevert(BaseTimelockedOracle.NoPendingRevokePausability.selector);
        oracle.activateRevokePausability();

        vm.expectRevert(BaseTimelockedOracle.NoPendingRevokePausability.selector);
        oracle.cancelRevokePausability();
    }

    function test_RevokePausability_RevertsIfAlreadyPending() public {
        oracle.queueRevokePausability();
        vm.expectRevert(BaseTimelockedOracle.ChangeAlreadyPending.selector);
        oracle.queueRevokePausability();
    }

    function test_RevokePausability_RevertsForNonOwner() public {
        vm.prank(nonOwner);
        vm.expectRevert();
        oracle.queueRevokePausability();
    }

    function test_RevokePausability_ActivateRevertsForNonOwner() public {
        oracle.queueRevokePausability();
        vm.warp(block.timestamp + 3 days);
        vm.prank(nonOwner);
        vm.expectRevert();
        oracle.activateRevokePausability();
    }

    function test_RevokePausability_CancelRevertsForNonOwner() public {
        oracle.queueRevokePausability();
        vm.prank(nonOwner);
        vm.expectRevert();
        oracle.cancelRevokePausability();
    }

    function test_RevokePausability_IsPermanent() public {
        oracle.queueRevokePausability();
        vm.warp(block.timestamp + 3 days);
        oracle.activateRevokePausability();

        // Cannot queue again after revoked
        vm.expectRevert(BaseTimelockedOracle.NotPausable.selector);
        oracle.queueRevokePausability();
    }
}
