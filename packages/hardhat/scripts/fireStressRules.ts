/**
 * Fire-drill script for the indexer stress monitor.
 *
 * Triggers a sequence of on-chain actions against a freshly-created market that
 * each satisfy one of the detector rules. Used with a local hardhat chain + a
 * local indexer pointed at it. Expected alerts land in whichever Slack channel
 * the indexer's SLACK_WEBHOOK_URL points to.
 *
 * Rules exercised:
 *   1. LP Exodus                       — >25% of pre-window TVL withdrawn in 1h
 *   2. LP Inflow                       — >10% of pre-window pool supplied in 1h
 *   3. MarketAdminChange (critical)    — via terminateMarket()
 *   4. MarketOwnershipTransferStarted  — via transferMarketOwnership()
 *
 * Rules not exercised here (require more setup — oracle manipulation, 25+ swaps,
 * settlement reverts): Liquidation Rate, Concentration Buy, Pool Zeroed, Share
 * Price Floor, BuyerTransferFailed.
 *
 * Prerequisites:
 *   - Hardhat chain running (pnpm chain) with contracts deployed (pnpm deploy)
 *   - Indexer running locally and pointed at the hardhat chain (every hardhat
 *     market passes the market filter, as non-prod app builds show them all;
 *     packages/indexer/watchlist.ts)
 */

import { ethers, deployments } from "hardhat";
import { parseUnits } from "ethers";

async function main() {
  const [owner, alice] = await ethers.getSigners();
  console.log(`🔑 Owner: ${owner.address}`);
  console.log(`🔑 Alice (transfer target): ${alice.address}`);

  // ─── Resolve deployed contracts ───────────────────────────────────────
  const swapCoreAddress = (await deployments.get("SwapCore")).address;
  const adminAddress = (await deployments.get("Admin")).address;
  const usdcAddress = (await deployments.get("MockERC20")).address;

  const swapCore = await ethers.getContractAt("SwapCore", swapCoreAddress);
  const admin = await ethers.getContractAt("Admin", adminAddress);
  const usdc = await ethers.getContractAt("MockERC20", usdcAddress);

  console.log(`🏛️  SwapCore: ${swapCoreAddress}`);
  console.log(`🏛️  Admin: ${adminAddress}`);
  console.log(`💵 MockUSDC: ${usdcAddress}`);

  // ─── Deploy fresh MockOracles with valid rates ────────────────────────
  const MockOracle = await ethers.getContractFactory("MockOracle");
  const referenceRateOracle = await MockOracle.deploy();
  await referenceRateOracle.waitForDeployment();
  await (await referenceRateOracle.setValue(parseUnits("0.05", 18))).wait();

  const baseSwapRateOracle = await MockOracle.deploy();
  await baseSwapRateOracle.waitForDeployment();
  await (await baseSwapRateOracle.setValue(parseUnits("0.05", 18))).wait();
  await (await baseSwapRateOracle.setCompoundedQuote(true)).wait(); // fixed slot: compounded-equivalent (E613)
  const floatingBaseSwapRateOracle = await MockOracle.deploy();
  await floatingBaseSwapRateOracle.waitForDeployment();
  await (await floatingBaseSwapRateOracle.setValue(parseUnits("0.05", 18))).wait();

  const riskPremiumOracle = await MockOracle.deploy();
  await riskPremiumOracle.waitForDeployment();
  await (await riskPremiumOracle.setValue(parseUnits("0.001", 18))).wait();

  // ─── Approve USDC for market-creation fee (Admin charges 50 USDC) ─────
  const feeAmount: bigint = await admin.CREATE_MARKET_FEE_AMOUNT();
  if (feeAmount > 0n) {
    console.log(`💰 Approving ${feeAmount} base units USDC for market creation fee`);
    await (await usdc.approve(swapCoreAddress, feeAmount)).wait();
  }

  // Fee acceptance bounds for createMarket: accept exactly the live Admin fee config,
  // valid for 1 hour — stale calldata cannot pay a fee activated after this read.
  const expectedFeeToken = await admin.CREATE_MARKET_FEE_TOKEN();
  const maxFeeAmount = feeAmount;
  const feeDeadline = BigInt((await ethers.provider.getBlock("latest"))!.timestamp) + 3600n;

  // ─── Create market with params that satisfy numBuckets*interval >= swapTerm ─
  const swapTerm = 86400;
  const numBuckets = 25;
  const bucketInterval = 3600; // 25 * 3600 = 90000 >= 86400 ✓
  const leverageMultiplier = parseUnits("95", 16);
  const utilFeeSlopeWad = parseUnits("0.01", 18);
  const kinkUtilization = parseUnits("0.9", 18);
  const maxKinkFeeWad = parseUnits("0.05", 18);
  const earlyExitFee = parseUnits("0", 18);
  const liquidationIncentive = parseUnits("0", 18);

  console.log("🏗️  Creating market...");
  const createTx = await swapCore.createMarket(
    referenceRateOracle.target,
    baseSwapRateOracle.target, // fixedBaseSwapRateOracle
    floatingBaseSwapRateOracle.target, // floatingBaseSwapRateOracle
    usdc.target,
    leverageMultiplier,
    swapTerm,
    utilFeeSlopeWad,
    kinkUtilization,
    maxKinkFeeWad,
    true, // earlyExitAllowed
    earlyExitFee,
    liquidationIncentive,
    numBuckets,
    bucketInterval,
    riskPremiumOracle.target,
    riskPremiumOracle.target,
    false, // lpWhitelistEnabled
    1, // minCollateral
    0, // rateConvention (Cumulative)
    0, // buyRateLimitWad
    false, // capEarlyExitGain
    expectedFeeToken, // expectedFeeToken (live Admin config, read above)
    maxFeeAmount, // maxFeeAmount
    feeDeadline, // deadline
  );
  const createReceipt = await createTx.wait();
  if (!createReceipt) throw new Error("createMarket receipt missing");

  let marketId: string | undefined;
  for (const log of createReceipt.logs) {
    try {
      const parsed = swapCore.interface.parseLog(log as any);
      if (parsed?.name === "MarketCreated") {
        marketId = parsed.args.marketId;
        break;
      }
    } catch {
      // not a SwapCore log
    }
  }
  if (!marketId) throw new Error("MarketCreated event not found");
  console.log(`✅ Market created: ${marketId}`);

  // ─── Approve USDC for LP supply ───────────────────────────────────────
  const supplyAllowance = parseUnits("500000", 6);
  await (await usdc.approve(swapCoreAddress, supplyAllowance)).wait();

  // ─── Scenario 1+2 setup: supply 100k BEFORE the rolling window ───────
  // The rules compare window activity against pre-window state. A fresh market
  // has zero pre-window supply, so we deposit, advance time past the window
  // length, then exercise the rules.
  console.log("📥 Supplying 100k USDC (pre-window baseline)...");
  await (await swapCore.supplyCollateral(marketId, parseUnits("100000", 6), owner.address, 0)).wait();

  console.log("⏩ Advancing time +1h+1s so the supply is now pre-window...");
  await ethers.provider.send("evm_increaseTime", [3601]);
  await ethers.provider.send("evm_mine", []);

  // ─── Scenario 1: LP Exodus ────────────────────────────────────────────
  // Withdraw 30k → 30% of 100k pre-window TVL > 25% threshold.
  console.log("📤 Withdrawing 30k USDC (expect LP Exodus alert)...");
  await (
    await swapCore.withdrawCollateral(marketId, parseUnits("30000", 6), owner.address, owner.address, 0, 0)
  ).wait();

  // ─── Scenario 2: LP Inflow ────────────────────────────────────────────
  // Supply 15k → 15% of 100k pre-window pool > 10% threshold.
  console.log("📥 Supplying 15k USDC (expect LP Inflow alert)...");
  await (await swapCore.supplyCollateral(marketId, parseUnits("15000", 6), owner.address, 0)).wait();

  // ─── Scenario 3: MarketAdminChange (critical) ─────────────────────────
  // terminateMarket emits MarketAdminChange(marketId, "terminateMarket", true).
  console.log("⛔ Terminating market (expect MarketAdminChange alert)...");
  await (await swapCore.terminateMarket(marketId)).wait();

  // ─── Scenario 4: MarketOwnershipTransferStarted (critical) ─────────────
  console.log(`🔄 Transferring market ownership to ${alice.address} (expect MarketOwnershipTransferStarted alert)...`);
  await (await swapCore.transferMarketOwnership(marketId, alice.address)).wait();

  // ─── Scenario 5 + 6: Protocol Setters (Admin contract path) ────────────
  // Validates that the indexer picks up events from AdminHardhat (different
  // contract + ABI than SwapCore). Both calls are immediate (no timelock).
  console.log(`🔧 Setting protocol multisig to ${alice.address} (expect ProtocolMultisigChanged alert)...`);
  await (await admin.setProtocolMultisig(alice.address)).wait();

  const newFeeRate = parseUnits("0.01", 18); // 1% queued fee
  console.log(`🔧 Queueing protocol fee rate ${newFeeRate} (expect ProtocolFeeRateQueued alert)...`);
  await (await admin.queueProtocolFeeRate(newFeeRate)).wait();

  // ─── Scenario 7-9: Oracle Setters (FixedRatePricingOracle path) ───────
  // Validates the oracle-signer / rate-bounds / max-rate-change detector paths.
  // Uses FixedRatePricingOracle_mock_fixed_rate_forecast (inherits BaseTimelockedOracle).
  let frpoAddress: string | undefined;
  try {
    frpoAddress = (await deployments.get("FixedRatePricingOracle_mock_fixed_rate_forecast")).address;
  } catch {
    // Deployment not found
  }
  if (!frpoAddress) {
    console.log("⚠️  Skipping oracle setter tests (FixedRatePricingOracle_mock_fixed_rate_forecast not deployed)");
  } else {
    const frpo = await ethers.getContractAt("FixedRatePricingOracle", frpoAddress);

    console.log(`🔧 Queueing add-signer on FixedRatePricingOracle ${frpoAddress} (expect SignerChangeQueued alert)...`);
    await (await frpo.queueAddSigner(alice.address)).wait();

    const newMin = parseUnits("-0.1", 18); // -10%
    const newMax = parseUnits("0.5", 18); // +50%
    console.log(`🔧 Queueing rate-bounds change (expect RateBoundsChangeQueued alert)...`);
    await (await frpo.queueRateBoundsChange(newMin, newMax)).wait();

    const newMaxRateAdj = parseUnits("0.2", 18); // 20%
    console.log(`🔧 Queueing max-rate-change change (expect MaxRateChangeChangeQueued alert)...`);
    await (await frpo.queueMaxRateChangeChange(newMaxRateAdj)).wait();
  }

  console.log("");
  console.log("🎉 Fire-drill complete. Expect 9 alerts in #stress-alerts-dev:");
  console.log("   1. LP Exodus");
  console.log("   2. LP Inflow");
  console.log("   3. Market Terminated (irreversible)");
  console.log("   4. Market Ownership Transfer Started");
  console.log("   5. Protocol Multisig Changed");
  console.log("   6. Protocol Fee Rate Queued");
  console.log("   7. Oracle Signer Change Queued (add)");
  console.log("   8. Oracle Rate Bounds Change Queued");
  console.log("   9. Oracle Max Rate Adj Change Queued");
  console.log("");
  console.log(`Market: ${marketId}`);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
