import { expect } from "chai";
import { ethers } from "hardhat";
import { parseUnits } from "ethers";
import { Errors } from "../../typechain-types/contracts/lib/Errors";

describe("SwapFormulas", function () {
  // Test constants - rates now in WAD format
  const NOTIONAL = parseUnits("5", 6); // 5 USDC (6 decimals)

  // Convert percentages to WAD (multiply by 1e18, divide by 100)
  const SWAP_RATE_WAD = parseUnits("6.2", 16); // 6.2% in WAD
  const BASE_RATE_WAD = parseUnits("6.0", 16); // 6.0% in WAD
  const LIQUIDATION_THRESHOLD_WAD = parseUnits("95", 16); // 99% in WAD
  const REFERENCE_RATE_12H_WAD = parseUnits("6.30", 16); // 6.0% in WAD
  const REFERENCE_RATE_24H_WAD = parseUnits("6.5", 16); // 6.5% in WAD
  const POOL_FEE_WAD = parseUnits("1.91", 16); // 1.91% in WAD

  const TERM = 86400; // 1 day in seconds
  const ENTRY_INDEX = parseUnits("1", 18); // 1.0 in WAD
  const SECONDS_ELAPSED_12H = 43200; // 12 hours
  const SECONDS_ELAPSED_24H = 86400; // 24 hours
  // Kinked utilization fee model parameters
  const UTIL_FEE_SLOPE_WAD = parseUnits("0.01", 18); // 1% per unit utilization (linear portion)
  const KINK_UTILIZATION = parseUnits("0.9", 18); // 90% kink point
  const MAX_KINK_FEE_WAD = parseUnits("0.05", 18); // 5% max additional fee from quadratic portion

  let swapFormulas: any;
  let errors: Errors;

  before(async function () {
    // Deploy the Errors library
    const ErrorsLib = await ethers.deployContract("Errors");
    await ErrorsLib.waitForDeployment();
    errors = ErrorsLib as any as Errors;

    // Deploy the library
    const SwapFormulasLib = await ethers.deployContract("SwapFormulas");
    await SwapFormulasLib.waitForDeployment();

    // Link the library when deploying the wrapper
    const SwapFormulasTestWrapper = await ethers.getContractFactory("SwapFormulasTestWrapper", {
      libraries: {
        SwapFormulas: await SwapFormulasLib.getAddress(),
      },
    });
    swapFormulas = await SwapFormulasTestWrapper.deploy();
    await swapFormulas.waitForDeployment();

    // Log the WAD values for verification
    console.log("WAD Constants:");
    console.log("SWAP_RATE_WAD:", SWAP_RATE_WAD.toString());
    console.log("BASE_RATE_WAD:", BASE_RATE_WAD.toString());
    console.log("LIQUIDATION_THRESHOLD_WAD:", LIQUIDATION_THRESHOLD_WAD.toString());
  });

  describe("Collateral Calculations", function () {
    it("should calculate buyer collateral correctly", async function () {
      // New signature: calculateBuyerCollateral(notional, baseRate, utilFee, riskPremium, term, leverageMultiplier)
      // Using BASE_RATE_WAD (6%) + some fees to get similar result to old SWAP_RATE_WAD (6.2%)
      const utilFee = parseUnits("0.1", 16); // 0.1%
      const riskPremium = parseUnits("0.001", 18); // 0.1%; // 0%
      const collateral = await swapFormulas.calculateBuyerCollateral(
        NOTIONAL,
        BASE_RATE_WAD, // 6%
        utilFee,
        riskPremium,
        TERM,
        LIQUIDATION_THRESHOLD_WAD,
      );
      expect(collateral).to.be.a("bigint");
      // With abs(6%) + 0.1% + 0.1% + 0% = 6.2% rate. Exact requirement is fractional (~894.x), and
      // calculateBuyerCollateral now rounds the requirement UP (ceiling) so split positions can't
      // capture per-swap rounding loss — hence 895 rather than the old floored 894.
      const expectedValueInWAD = 895n;
      expect(collateral).to.equal(expectedValueInWAD);
    });

    it("should calculate LP collateral correctly", async function () {
      const collateral = await swapFormulas.calculateLPCollateral(
        NOTIONAL,
        BASE_RATE_WAD,
        TERM,
        LIQUIDATION_THRESHOLD_WAD,
      );
      expect(collateral).to.be.a("bigint");
      // Ceiling rounding (see buyer-collateral test): exact requirement ~865.x rounds up to 866.
      const expectedValueInWAD = 866n;
      expect(collateral).to.equal(expectedValueInWAD);
    });
  });

  describe("Index Calculations", function () {
    it("should calculate current floating index correctly at 12 hours", async function () {
      const index = await swapFormulas.calculateNewRateIndex(ENTRY_INDEX, REFERENCE_RATE_12H_WAD, SECONDS_ELAPSED_12H);
      expect(index).to.be.a("bigint");
      console.log("12h index result:", index.toString());
      const expectedIndex = 1000086301369863013n;
      expect(index).to.equal(expectedIndex);
    });

    it("should calculate current floating index correctly at 24 hours", async function () {
      const index = await swapFormulas.calculateNewRateIndex(ENTRY_INDEX, REFERENCE_RATE_24H_WAD, SECONDS_ELAPSED_24H);
      expect(index).to.be.a("bigint");
      console.log("24h index result:", index.toString());
      const expectedIndex = 1000178082191780821n;
      expect(index).to.equal(expectedIndex);
    });
  });

  describe("Market Type 0 Payments", function () {
    it("should calculate fixed payment correctly", async function () {
      // calculateSwapPayment now returns payment in 6-decimal USD (same as notional)
      const payment = await swapFormulas.calculateSwapPayment(NOTIONAL, SWAP_RATE_WAD, SECONDS_ELAPSED_24H, 0, 0);
      expect(payment).to.be.a("bigint");
      console.log("Fixed payment result:", payment.toString());
      // Formula: (notional * swapRateWad * timeElapsed) / (SECONDS_IN_YEAR * 1e18)
      const expectedPayment = 849n;
      expect(payment).to.equal(expectedPayment);
    });

    it("should calculate floating payment correctly", async function () {
      const currentFloatingIndex = await swapFormulas.calculateNewRateIndex(
        ENTRY_INDEX,
        REFERENCE_RATE_24H_WAD,
        SECONDS_ELAPSED_24H,
      );
      const derivedFloatingPaymentRate = await swapFormulas.deriveRateFromIndex(
        ENTRY_INDEX,
        currentFloatingIndex,
        SECONDS_ELAPSED_24H,
        0, // RateConvention.Cumulative — preserves pre-patch behavior for this test
      );
      // calculateSwapPayment now returns payment in 6-decimal USD (same as notional)
      const payment = await swapFormulas.calculateSwapPayment(
        NOTIONAL,
        derivedFloatingPaymentRate,
        SECONDS_ELAPSED_24H,
        0,
        0,
      );
      expect(payment).to.be.a("bigint");
      console.log("Floating payment result:", payment.toString());
      const expectedPayment = 890n;
      expect(payment).to.equal(expectedPayment);
      // Should be similar to your original 187671n
    });
  });

  describe("Swap Interest Rate", function () {
    it("should calculate swap interest rate as baseRate + poolFee", async function () {
      // Note: calculateSwapInterestRate computes baseRate + poolFee only
      // Risk premium is added separately in calculateSwapRateFromParams during swap purchase
      const rate = await swapFormulas.calculateSwapInterestRate(BASE_RATE_WAD, POOL_FEE_WAD);
      expect(rate).to.be.a("bigint");
      console.log("Total swap rate:", rate.toString());
      // 6% baseRate + 1.91% poolFee = 7.91%
      const expectedRate = 79100000000000000n;
      expect(rate).to.equal(expectedRate);
    });
  });

  describe("Utilization Fee Calculations", function () {
    // Test constants for large pool tests
    const AVAILABLE_LIQUIDITY_FULL = parseUnits("1500000000", 6); // $1.5B available
    const TRADE_SIZE_SMALL = parseUnits("1000000", 6); // $1M trade

    it("should calculate linear fee below kink (utilization < 90%)", async function () {
      // Fresh pool: totalLiquidity = availableLiquidity = $100, tradeSize = $50 → uPost = 50%
      const totalLiquidity = parseUnits("100", 6);
      const tradeSize = parseUnits("50", 6);

      const fee = await swapFormulas.calculateUtilizationFee(
        tradeSize,
        totalLiquidity,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );

      // Integral formula for fresh pool (uPre=0), linear region:
      // avg fee = slope * uPost / 2 = 0.01 * 0.5 / 2 = 0.0025 = 0.25%
      // In WAD: 2.5e15
      const expectedFee = parseUnits("0.0025", 18);
      expect(fee).to.equal(expectedFee);
    });

    it("should calculate fee at exactly kink point (90% utilization)", async function () {
      // Fresh pool: totalLiquidity = availableLiquidity = $100, tradeSize = $90 → uPost = 90% = kink
      const totalLiquidity = parseUnits("100", 6);
      const tradeSize = parseUnits("90", 6);

      const fee = await swapFormulas.calculateUtilizationFee(
        tradeSize,
        totalLiquidity,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );

      // avg fee = slope * kink / 2 = 0.01 * 0.9 / 2 = 0.0045 = 0.45%
      const expectedFee = parseUnits("0.0045", 18);
      expect(fee).to.equal(expectedFee);
    });

    it("should calculate quadratic fee above kink (utilization > 90%)", async function () {
      // Fresh pool: totalLiquidity = availableLiquidity = $100, tradeSize = $95 → uPost = 95%
      const totalLiquidity = parseUnits("100", 6);
      const tradeSize = parseUnits("95", 6);

      const fee = await swapFormulas.calculateUtilizationFee(
        tradeSize,
        totalLiquidity,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );

      // Integral from 0→0.95: F(0.95) = F_lin(kink) + linearTerm + cubicTerm
      // F_lin(kink) = 0.01 * 0.9^2 / 2 = 0.00405
      // linearTerm  = 0.01 * 0.9 * 0.05 = 0.00045
      // cubicTerm   = 0.05 * 0.05^3 / (3 * 0.1^2) = 0.05 * 0.000125 / 0.03 ≈ 2.083e-4
      // F(0.95) ≈ 4708333333333333 (WAD units)
      // avg fee = F(0.95) * totalLiquidity / tradeSize = 4708333333333333 * 100 / 95 = 4956140350877192
      const expectedFee = 4956140350877192n;
      expect(fee).to.equal(expectedFee);
    });

    it("should calculate maximum fee at 100% utilization", async function () {
      // Fresh pool: totalLiquidity = availableLiquidity = $100, tradeSize = $100 → uPost = 100%
      const totalLiquidity = parseUnits("100", 6);
      const tradeSize = parseUnits("100", 6);

      const fee = await swapFormulas.calculateUtilizationFee(
        tradeSize,
        totalLiquidity,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );

      // Integral from 0→1: F(1) = F_lin(kink) + linearTerm + cubicTerm
      // F_lin(kink) = 0.01 * 0.81 / 2 = 0.00405
      // linearTerm  = 0.01 * 0.9 * 0.1  = 0.0009
      // cubicTerm   = 0.05 * 0.1^3 / (3 * 0.1^2) = 0.05 * 0.1 / 3 ≈ 1.6667e-3
      // F(1) = 6616666666666666 (WAD units); avg fee = F(1) (since tradeSize == totalLiquidity)
      const expectedFee = 6616666666666666n;
      expect(fee).to.equal(expectedFee);
    });

    it("should show fees increase monotonically with utilization", async function () {
      const totalLiquidity = parseUnits("100", 6);
      const utilizationLevels = [10n, 30n, 50n, 70n, 90n, 95n, 99n];

      let previousFee = 0n;
      for (const util of utilizationLevels) {
        const tradeSize = parseUnits(util.toString(), 6);
        const fee = await swapFormulas.calculateUtilizationFee(
          tradeSize,
          totalLiquidity,
          totalLiquidity,
          UTIL_FEE_SLOPE_WAD,
          KINK_UTILIZATION,
          MAX_KINK_FEE_WAD,
        );

        expect(fee).to.be.gt(previousFee);
        previousFee = fee;
      }
    });

    it("should show steeper fee increase above kink than below", async function () {
      const totalLiquidity = parseUnits("100", 6);

      // Calculate fee increase from 80% to 85% (below kink)
      const fee80 = await swapFormulas.calculateUtilizationFee(
        parseUnits("80", 6),
        totalLiquidity,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );
      const fee85 = await swapFormulas.calculateUtilizationFee(
        parseUnits("85", 6),
        totalLiquidity,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );
      const increaseBeforeKink = fee85 - fee80;

      // Calculate fee increase from 92% to 97% (above kink, same 5% delta)
      const fee92 = await swapFormulas.calculateUtilizationFee(
        parseUnits("92", 6),
        totalLiquidity,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );
      const fee97 = await swapFormulas.calculateUtilizationFee(
        parseUnits("97", 6),
        totalLiquidity,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );
      const increaseAfterKink = fee97 - fee92;

      // Fee increase should be steeper above the kink due to quadratic growth
      expect(increaseAfterKink).to.be.gt(increaseBeforeKink);
    });

    it("should calculate very low fee for small trade on empty pool", async function () {
      const fee = await swapFormulas.calculateUtilizationFee(
        TRADE_SIZE_SMALL,
        AVAILABLE_LIQUIDITY_FULL,
        AVAILABLE_LIQUIDITY_FULL,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );

      // $1M / $1.5B = 0.000667 utilization; integral avg fee = slope * uPost / 2 ≈ 0.000333%
      expect(fee).to.be.gt(0n);
      expect(fee).to.be.lt(parseUnits("0.0001", 18)); // Less than 0.01%
    });

    it("should revert when trade size exceeds available liquidity", async function () {
      const oversizedTrade = parseUnits("2000000000", 6); // $2B trade (exceeds available)

      await expect(
        swapFormulas.calculateUtilizationFee(
          oversizedTrade,
          AVAILABLE_LIQUIDITY_FULL,
          AVAILABLE_LIQUIDITY_FULL,
          UTIL_FEE_SLOPE_WAD,
          KINK_UTILIZATION,
          MAX_KINK_FEE_WAD,
        ),
      ).to.be.revertedWithCustomError(errors, "E702");
    });

    it("should demonstrate kinked fee scaling across different utilization levels", async function () {
      const totalLiquidity = parseUnits("100", 6);
      const testCases = [
        { utilization: 10n, name: "10% utilization" },
        { utilization: 50n, name: "50% utilization" },
        { utilization: 80n, name: "80% utilization" },
        { utilization: 90n, name: "90% utilization (kink)" },
        { utilization: 95n, name: "95% utilization" },
        { utilization: 100n, name: "100% utilization" },
      ];

      console.log("\nKinked fee scaling demonstration (integral-based):");

      for (const testCase of testCases) {
        const tradeSize = parseUnits(testCase.utilization.toString(), 6);
        const fee = await swapFormulas.calculateUtilizationFee(
          tradeSize,
          totalLiquidity,
          totalLiquidity,
          UTIL_FEE_SLOPE_WAD,
          KINK_UTILIZATION,
          MAX_KINK_FEE_WAD,
        );

        const feePercent = Number(fee) / Number(parseUnits("1", 16)); // Convert WAD to percentage
        console.log(`${testCase.name}: ${feePercent.toFixed(4)}% fee`);
      }
    });

    // Regression (L-51): at a rounding-boundary pool state a dust follow-up trade used to make the
    // floored uPost fall below the ceiling-rounded uPre, underflowing integralPost - integralPre and
    // reverting. uPre/uPost now both floor the locked fraction, so uPost >= uPre holds structurally.
    it("should not revert on a dust trade at a rounding-boundary state (L-51)", async function () {
      // total=3e18, available=1e18 -> locked·WAD/total = 2/3, whose ceil/floor straddle a WAD quantum.
      const totalLiquidity = parseUnits("3", 18);
      const availableLiquidity = parseUnits("1", 18);
      const dustTrade = 1n; // 1 wei: under old ceil(uPre)/floor(uPost) this inverted the integrals

      const fee = await swapFormulas.calculateUtilizationFee(
        dustTrade,
        availableLiquidity,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );

      // Sub-quantum dust quantizes to a zero fee; the contract must resolve rather than panic.
      expect(fee).to.be.gte(0n);
    });

    it("should keep the integral fee path-independent across a split at a boundary (L-51)", async function () {
      // Same boundary pool; a single trade and its two-leg split must charge the same total fee,
      // which requires leg 1's uPost to equal leg 2's uPre (now guaranteed by consistent flooring).
      const totalLiquidity = parseUnits("3", 18);
      const availableLiquidity = parseUnits("1", 18);
      const legSize = parseUnits("0.4", 18);

      const single = await swapFormulas.calculateUtilizationFee(
        legSize * 2n,
        availableLiquidity,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );
      const leg1 = await swapFormulas.calculateUtilizationFee(
        legSize,
        availableLiquidity,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );
      const leg2 = await swapFormulas.calculateUtilizationFee(
        legSize,
        availableLiquidity - legSize,
        totalLiquidity,
        UTIL_FEE_SLOPE_WAD,
        KINK_UTILIZATION,
        MAX_KINK_FEE_WAD,
      );

      // Fees are average rates; total paid = rate·size, so compare size-weighted totals.
      const singleTotal = single * legSize * 2n;
      const splitTotal = leg1 * legSize + leg2 * legSize;
      const tolerance = legSize; // <=1 WAD-quantum of rounding slack per leg
      const diff = singleTotal > splitTotal ? singleTotal - splitTotal : splitTotal - singleTotal;
      expect(diff).to.be.lte(tolerance);
    });
  });

  describe("Utilization Fee with Random Base Rates", function () {
    it("should calculate utilization fee for 100 random base rates between 5% and 6%", async function () {
      const collateralAmount = parseUnits("1000000", 6); // $1M collateral
      const term = 28800; // ~8 hours
      const liqThreshold = parseUnits("95", 16); // 95% WAD
      const tradeSize = parseUnits("1000000", 6); // $1M trade

      for (let i = 0; i < 100; i++) {
        // Generate random base rate between 5.0 and 6.0%
        const randomRate = 5 + Math.random();
        const baseRateWad = parseUnits(randomRate.toFixed(16), 16);

        // Fresh pool: totalLiquidity = availableLiquidity (collateral fully unlocked)
        const availableLiquidity = await swapFormulas.calculateAvailableLiquidity(
          collateralAmount,
          baseRateWad,
          term,
          liqThreshold,
        );

        const fee = await swapFormulas.calculateUtilizationFee(
          tradeSize,
          availableLiquidity,
          availableLiquidity,
          UTIL_FEE_SLOPE_WAD,
          KINK_UTILIZATION,
          MAX_KINK_FEE_WAD,
        );

        console.log(
          `Test ${i + 1}: baseRate = ${randomRate.toFixed(4)}% => availableLiquidity = ${availableLiquidity.toString()} => utilizationFee = ${fee.toString()}`,
        );

        expect(fee).to.be.a("bigint");
      }
    });
  });
});
