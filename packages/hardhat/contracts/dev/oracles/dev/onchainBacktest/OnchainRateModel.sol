// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.34;

import { Ownable2Step } from "@openzeppelin/contracts/access/Ownable2Step.sol";
import { Ownable } from "@openzeppelin/contracts/access/Ownable.sol";
import { Math } from "@openzeppelin/contracts/utils/math/Math.sol";

import { ITenorRateOracle, IRateOracle, IOracleMetadata } from "../../../../interfaces/External.sol";
import { SwapFormulas } from "../../../../lib/SwapFormulas.sol";
import { FixedPointMathLib } from "solady/src/utils/FixedPointMathLib.sol";

/**
 * @title OnchainRateModel
 * @notice Autonomous onchain interest rate pricing model. Distills the off-chain lambda
 *         (CIR calibration + Monte Carlo TWAR forecasts) into a single contract that
 *         reads a reference rate oracle, incrementally calibrates CIR parameters via
 *         EWMA, and computes tenor-bucketed TWAR forecasts using the CIR closed-form
 *         solution: E[TWAR(0,T)] = θ + (r₀ - θ)·(1 - e^(-κT))/(κT).
 *
 * @dev    Implements ITenorRateOracle so it can be used as a drop-in replacement for
 *         FixedRatePricingOracle when passed as `baseSwapRateOracle` to SwapCore.
 *
 *         The contract is a pure view of analytical CIR math — no Monte Carlo paths,
 *         no storage of pre-computed forecasts. Every `getRateByTenor` call computes
 *         the answer from the current θ, κ, σ parameters.
 *
 *         Parameters are updated in two ways:
 *         1. `poke()` — permissionless, reads the reference oracle and updates θ, σ via
 *            EWMA. Can be called every block, on swap entry, or by a keeper.
 *         2. `setKappa()` — owner-only, governance-controlled. Kappa is calibrated
 *            off-chain via MLE on historical data (backtested) and set here.
 */
contract OnchainRateModel is Ownable2Step, ITenorRateOracle {
    // ============ Constants ============

    uint256 public constant WAD = 1e18;
    int256 public constant WAD_INT = 1e18;
    uint256 public constant SECONDS_IN_YEAR = 31_536_000;

    /// @dev Minimum κT below which we short-circuit TWAR to r₀ (avoid div by 0).
    ///      κT = 1e10 in WAD → corresponds to ~3 seconds at κ=1.0, negligible.
    uint256 public constant MIN_KAPPA_T_WAD = 1e10;

    // ============ State: Reference ============

    /// @notice The upstream reference rate oracle (e.g. ReferenceRateAave)
    IRateOracle public referenceRateOracle;

    /// @notice Human-readable description
    string public description;

    // ============ State: CIR Parameters ============

    /// @notice Long-run mean rate (EWMA of observed rates), WAD
    int256 public theta;

    /// @notice Volatility parameter σ, WAD. Stored as the CIR σ (not σ²).
    ///         The EWMA accumulator below holds σ², converted to σ on demand.
    uint256 public sigma;

    /// @notice Mean reversion speed κ (per year), WAD.
    ///         Set by owner after off-chain MLE calibration, updated only via setKappa.
    uint256 public kappa;

    /// @notice Latest observed rate from the reference oracle (WAD, signed)
    int256 public lastObservedRate;

    // ============ State: EWMA Accumulators ============

    /// @notice EWMA decay factor λ ∈ (0, 1), WAD scale.
    ///         Larger λ → slower moving average.
    ///         λ = 0.99 with hourly updates ≈ 100-hour half-life (~4 days).
    uint256 public ewmaDecay;

    /// @notice Accumulated EWMA variance (in WAD² → i.e. (WAD*WAD) / WAD = WAD scale).
    ///         Updated via: var_new = (λ·var_old + (1-λ)·(r-θ)²) / WAD
    uint256 public ewmaVariance;

    /// @notice Number of observations consumed so far
    uint64 public observationCount;

    /// @notice Minimum observations before forecasts are considered valid
    uint64 public minObservations;

    /// @notice Timestamp of the last poke()
    uint64 public lastUpdateTimestamp;

    // ============ State: Circuit Breakers ============

    /// @notice Maximum allowed absolute rate (WAD). Forecasts above this revert.
    int256 public maxRateBoundWad;

    /// @notice Minimum allowed absolute rate (WAD)
    int256 public minRateBoundWad;

    /// @notice Maximum staleness for rates to be considered valid (seconds)
    uint256 public maxAgeSec;

    // ============ Events ============

    event Poked(int256 observedRate, int256 theta, uint256 sigma, uint64 observationCount);
    event KappaUpdated(uint256 oldKappa, uint256 newKappa);
    event EwmaDecayUpdated(uint256 oldDecay, uint256 newDecay);
    event BoundsUpdated(int256 minRateBoundWad, int256 maxRateBoundWad);
    event MaxAgeUpdated(uint256 oldAge, uint256 newAge);
    event ReferenceOracleUpdated(address oldOracle, address newOracle);
    event MinObservationsUpdated(uint64 oldMin, uint64 newMin);

    // ============ Errors ============

    error InvalidDecay();
    error InvalidKappa();
    error InvalidBounds();
    error InvalidOracle();
    error OracleReadFailed();
    error RateOutOfBounds(int256 rate);
    error NotWarmed();
    error Stale();

    // ============ Constructor ============

    /**
     * @param _referenceOracle Address of the upstream IRateOracle (reference rate source)
     * @param _description Human-readable description
     * @param _ewmaDecay EWMA decay λ in WAD (e.g. 0.99e18)
     * @param _initialKappa Initial mean reversion speed κ (per year), WAD
     * @param _initialTheta Initial long-run mean θ, WAD. Seeded from expected rate.
     * @param _initialSigma Initial σ, WAD. Seeded from historical backtest.
     * @param _minObservations Minimum observations before forecasts are valid
     * @param _minRateBoundWad Minimum allowed rate, WAD (can be negative)
     * @param _maxRateBoundWad Maximum allowed rate, WAD
     * @param _maxAgeSec Maximum staleness for valid forecasts, seconds
     */
    constructor(
        address _referenceOracle,
        string memory _description,
        uint256 _ewmaDecay,
        uint256 _initialKappa,
        int256 _initialTheta,
        uint256 _initialSigma,
        uint64 _minObservations,
        int256 _minRateBoundWad,
        int256 _maxRateBoundWad,
        uint256 _maxAgeSec
    ) Ownable(msg.sender) {
        if (_referenceOracle == address(0)) revert InvalidOracle();
        if (_ewmaDecay == 0 || _ewmaDecay >= WAD) revert InvalidDecay();
        if (_initialKappa == 0) revert InvalidKappa();
        if (_minRateBoundWad >= _maxRateBoundWad) revert InvalidBounds();
        if (_maxAgeSec == 0) revert InvalidBounds();

        referenceRateOracle = IRateOracle(_referenceOracle);
        description = _description;
        ewmaDecay = _ewmaDecay;
        kappa = _initialKappa;
        theta = _initialTheta;
        sigma = _initialSigma;
        // Seed variance consistently with sigma so getStdDev works pre-warmup.
        ewmaVariance = Math.mulDiv(_initialSigma, _initialSigma, WAD);
        minObservations = _minObservations;
        minRateBoundWad = _minRateBoundWad;
        maxRateBoundWad = _maxRateBoundWad;
        maxAgeSec = _maxAgeSec;
    }

    // ============ Update (poke) ============

    /**
     * @notice Reads the reference oracle, pushes the observation into the EWMA
     *         accumulators, and updates θ and σ. Permissionless.
     * @return observedRate The rate that was read from the reference oracle (WAD)
     */
    function poke() external returns (int256 observedRate) {
        (int256 rate, bool isValid) = referenceRateOracle.getRate();
        if (!isValid) revert OracleReadFailed();

        // Normalize to WAD (oracle might use non-18 decimals)
        observedRate = _normalizeToWadSigned(rate, referenceRateOracle.decimals());

        // Reject readings outside configured bounds — protects EWMA state from
        // oracle corruption or temporary spikes.
        if (observedRate < minRateBoundWad || observedRate > maxRateBoundWad) {
            revert RateOutOfBounds(observedRate);
        }

        _updateEwma(observedRate);

        emit Poked(observedRate, theta, sigma, observationCount);
    }

    /**
     * @notice Internal EWMA update. Splits out so tests / governance flows can exercise
     *         the math without requiring a live oracle.
     * @dev    The constructor seeds theta/sigma/variance with sensible initial values,
     *         so we run the standard EWMA recursion from the first observation onward.
     *         This means the deployer MUST pass an initialTheta close to the expected
     *         rate — passing zero will bias the first several observations toward zero.
     */
    function _updateEwma(int256 observedRate) internal {
        uint256 lambda = ewmaDecay;
        uint256 oneMinusLambda = WAD - lambda;

        // theta_new = (lambda*theta_old + (1-lambda)*observedRate) / WAD
        // All values in WAD. theta can be negative, so compute in int256.
        int256 thetaOld = theta;
        int256 weighted = (thetaOld * int256(lambda) + observedRate * int256(oneMinusLambda)) / WAD_INT;
        theta = weighted;

        // variance_new = (lambda*variance_old + (1-lambda)*(r-theta_new)²) / WAD
        // Use theta_new for the deviation (standard EWMA-of-squared-residuals form).
        int256 diff = observedRate - weighted;
        uint256 diffSq = uint256((diff * diff) / WAD_INT); // WAD scale
        uint256 varOld = ewmaVariance;
        ewmaVariance = (varOld * lambda + diffSq * oneMinusLambda) / WAD;

        // sigma = sqrt(variance), both in WAD scale.
        // sigma_wad = sqrt(variance_wad * WAD) — preserves WAD scaling through the sqrt.
        sigma = Math.sqrt(ewmaVariance * WAD);

        lastObservedRate = observedRate;
        observationCount += 1;
        lastUpdateTimestamp = uint64(block.timestamp);
    }

    // ============ TWAR Computation ============

    /**
     * @notice Closed-form CIR expected time-weighted average rate over [0, T].
     *
     *         E[TWAR] = θ + (r₀ - θ) · (1 - e^(-κT)) / (κT)
     *
     *         Exact under CIR dynamics; replaces Monte Carlo path averaging entirely.
     *
     * @param r0 The current spot rate (WAD, signed)
     * @param tenorSeconds The horizon T in seconds
     * @return twar The expected average rate over the horizon (WAD, signed)
     */
    function computeTwar(int256 r0, uint256 tenorSeconds) public view returns (int256 twar) {
        int256 thetaMem = theta;
        uint256 kappaMem = kappa;

        // κT = κ * tenorSeconds / SECONDS_IN_YEAR  (WAD scale)
        uint256 kappaT = Math.mulDiv(kappaMem, tenorSeconds, SECONDS_IN_YEAR);

        // Short-circuit: tiny horizons → TWAR ≈ r₀
        if (kappaT <= MIN_KAPPA_T_WAD) {
            return r0;
        }

        // e^(-κT)
        int256 expNegKT = FixedPointMathLib.expWad(-int256(kappaT));

        // decay = (1 - e^(-κT)) / (κT), WAD scale
        int256 oneMinusExp = WAD_INT - expNegKT;
        int256 decay = (oneMinusExp * WAD_INT) / int256(kappaT);

        // TWAR = θ + (r₀ - θ) · decay
        int256 diff = r0 - thetaMem;
        twar = thetaMem + (diff * decay) / WAD_INT;
    }

    /**
     * @notice Analytical standard deviation of the CIR integrated rate over [0, T].
     *
     *         Under CIR, Var[∫₀ᵀ r(s) ds] ≈ (σ²·r₀ / κ²) · 2·(κT - 1 + e^(-κT))
     *         and stddev(TWAR) = stddev(∫r) / T.
     *
     *         This is an approximation (drops the θ-dependent long-run variance term,
     *         which becomes non-negligible only for very long tenors) — sufficient for
     *         confidence interval calibration in our tenor range (7d–365d).
     *
     * @param r0 Current spot rate (WAD)
     * @param tenorSeconds The horizon T in seconds
     * @return stddev Standard deviation of TWAR (WAD, unsigned)
     */
    function computeStdDev(int256 r0, uint256 tenorSeconds) public view returns (uint256 stddev) {
        if (r0 <= 0 || sigma == 0 || kappa == 0) return 0;

        uint256 kappaMem = kappa;
        uint256 sigmaMem = sigma;

        // T in WAD years
        uint256 tWad = Math.mulDiv(tenorSeconds, WAD, SECONDS_IN_YEAR);

        // κT (WAD)
        uint256 kappaT = Math.mulDiv(kappaMem, tWad, WAD);
        if (kappaT <= MIN_KAPPA_T_WAD) return 0;

        // 2·(κT - 1 + e^(-κT))
        int256 expNegKT = FixedPointMathLib.expWad(-int256(kappaT));
        // κT - WAD + e^(-κT), all in WAD
        int256 bracket = int256(kappaT) - WAD_INT + expNegKT;
        if (bracket <= 0) return 0; // guard against rounding
        uint256 twoBracket = 2 * uint256(bracket);

        // σ² in WAD (we stored σ, so σ² = σ·σ/WAD)
        uint256 sigmaSq = Math.mulDiv(sigmaMem, sigmaMem, WAD);

        // κ² in WAD
        uint256 kappaSq = Math.mulDiv(kappaMem, kappaMem, WAD);
        if (kappaSq == 0) return 0;

        // Var[∫r ds] = (σ² · r₀ / κ²) · twoBracket
        // In WAD: sigmaSq * r0 / kappaSq * twoBracket / WAD
        uint256 r0Abs = uint256(r0);
        uint256 varIntegral = Math.mulDiv(sigmaSq, r0Abs, kappaSq);
        varIntegral = Math.mulDiv(varIntegral, twoBracket, WAD);

        // Var[TWAR] = Var[∫r ds] / T²
        // tWad² = tWad * tWad / WAD
        uint256 tSq = Math.mulDiv(tWad, tWad, WAD);
        if (tSq == 0) return 0;
        uint256 varTwar = Math.mulDiv(varIntegral, WAD, tSq);

        // stddev = sqrt(var), keeping WAD scale
        stddev = Math.sqrt(varTwar * WAD);
    }

    // ============ ITenorRateOracle ============

    /// @inheritdoc IOracleMetadata
    function decimals() external pure returns (uint8) {
        return 18;
    }

    /// @inheritdoc ITenorRateOracle
    function getRateByTenor(uint256 tenorSeconds) external view returns (int256 rate, bool isValid) {
        if (observationCount < minObservations) return (0, false);
        if (block.timestamp - lastUpdateTimestamp > maxAgeSec) return (0, false);

        int256 twar = computeTwar(lastObservedRate, tenorSeconds);

        // Enforce bounds
        if (twar < minRateBoundWad || twar > maxRateBoundWad) return (0, false);
        return (twar, true);
    }

    /// @inheritdoc ITenorRateOracle
    function getRates(uint256[] calldata tenorSeconds) external view returns (int256[] memory rates, bool isValid) {
        uint256 len = tenorSeconds.length;
        rates = new int256[](len);

        if (observationCount < minObservations) return (rates, false);
        if (block.timestamp - lastUpdateTimestamp > maxAgeSec) return (rates, false);

        int256 r0 = lastObservedRate;
        int256 minB = minRateBoundWad;
        int256 maxB = maxRateBoundWad;

        for (uint256 i = 0; i < len; i++) {
            int256 twar = computeTwar(r0, tenorSeconds[i]);
            if (twar < minB || twar > maxB) return (rates, false);
            rates[i] = twar;
        }
        isValid = true;
    }

    // ============ Admin ============

    function setKappa(uint256 newKappa) external onlyOwner {
        if (newKappa == 0) revert InvalidKappa();
        emit KappaUpdated(kappa, newKappa);
        kappa = newKappa;
    }

    function setEwmaDecay(uint256 newDecay) external onlyOwner {
        if (newDecay == 0 || newDecay >= WAD) revert InvalidDecay();
        emit EwmaDecayUpdated(ewmaDecay, newDecay);
        ewmaDecay = newDecay;
    }

    function setRateBounds(int256 newMin, int256 newMax) external onlyOwner {
        if (newMin >= newMax) revert InvalidBounds();
        minRateBoundWad = newMin;
        maxRateBoundWad = newMax;
        emit BoundsUpdated(newMin, newMax);
    }

    function setMaxAge(uint256 newMaxAge) external onlyOwner {
        if (newMaxAge == 0) revert InvalidBounds();
        emit MaxAgeUpdated(maxAgeSec, newMaxAge);
        maxAgeSec = newMaxAge;
    }

    function setReferenceOracle(address newOracle) external onlyOwner {
        if (newOracle == address(0)) revert InvalidOracle();
        emit ReferenceOracleUpdated(address(referenceRateOracle), newOracle);
        referenceRateOracle = IRateOracle(newOracle);
    }

    function setMinObservations(uint64 newMin) external onlyOwner {
        emit MinObservationsUpdated(minObservations, newMin);
        minObservations = newMin;
    }

    // ============ Internal Helpers ============

    /// @dev Normalize a signed rate in its native decimals to WAD (1e18).
    function _normalizeToWadSigned(int256 rate, uint8 oracleDecimals) internal pure returns (int256) {
        if (oracleDecimals == 18) return rate;
        if (oracleDecimals < 18) {
            return rate * int256(10 ** (18 - oracleDecimals));
        }
        return rate / int256(10 ** (oracleDecimals - 18));
    }
}
