import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import * as chains from "wagmi/chains";

/**
 * Sepolia-only mock base-rate leaves for the Aave V3 USDC borrow test market.
 *
 * Sepolia has no usable live Aave V3 USDC cumulative-index history to seed an
 * IndexBaseRateV1 TWAR stack, so we mock the base-rate half of the canonical
 * wiring while keeping the exact topology shape (see marketCreationRiskParams/
 * aave_launch_markets.md). The risk-premium half is likewise mocked: a
 * StaticRiskPremiumOracle (immutable rate, always valid) fills both premium
 * slots, so no signer/lambda feed is needed on Sepolia.
 *
 * Deploys the named artifacts that prodMarkets.config.ts (sepolia) references:
 *   - MockCumulativeOnlyOracle_aave_v3_usdc_borrow  → market.referenceRateOracle
 *       (bare cumulative source, rateConvention = Cumulative(0); auto-projects ~5%)
 *   - MockTenorRate_aave_v3_usdc_borrow (MockOracle) → downstream for the
 *       UpgradableTenorRateOracle wrapper used as the FIXED-side baseSwapRateOracle.
 *       Seeded with isCompoundedTenorQuote() == true — the market-creation quote-
 *       semantics gate requires the fixed slot to attest a compounded-equivalent
 *       quote (E613), and the wrapper freezes the flag at construction.
 *   - MockTenorRateRaw_aave_v3_usdc_borrow (MockOracle) → downstream for the
 *       FLOATING-side wrapper. Left un-attested (flag false): the gate rejects a
 *       compounded attestation on the floating slot (E614), so the two slots need
 *       distinct wrappers over distinct downstreams.
 *   - StaticRiskPremiumOracle_aave_v3_usdc_borrow → market.riskPremiumOracle for
 *       BOTH the fixed and floating legs (dumb static 0.1% premium, isValid
 *       always true — no staleness, no signer set).
 *       Deploy the wrappers after this with:
 *         pnpm run deploy deploy-upgradable-wrapper --network sepolia \
 *           --kind tenor --name aave_v3_usdc_borrow \
 *           --downstream MockTenorRate_aave_v3_usdc_borrow --tenor 86400
 *         pnpm run deploy deploy-upgradable-wrapper --network sepolia \
 *           --kind tenor --name aave_v3_usdc_borrow_raw \
 *           --downstream MockTenorRateRaw_aave_v3_usdc_borrow --tenor 86400
 */
const FIVE_PCT_WAD = 50000000000000000n; // 5e16 = 5% in WAD

const deploySepoliaMockBaseOracles: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployments, ethers, getNamedAccounts } = hre;
  const { deploy } = deployments;
  const { deployer } = await getNamedAccounts();

  console.log("🧪 Deploying Sepolia mock base-rate leaves (Aave V3 USDC borrow)...");

  // Bare cumulative source → referenceRateOracle (convention 0). Defaults already
  // seed _cumulativeIndex = 1e27 (RAY) and _projectionRate = 5e16 (5%).
  const cumulative = await deploy("MockCumulativeOnlyOracle_aave_v3_usdc_borrow", {
    contract: "MockCumulativeOnlyOracle",
    from: deployer,
    args: [],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
    proxy: false,
  });

  // Tenor-rate downstream for the UpgradableTenorRateOracle wrapper. MockOracle
  // defaults _value = 1e18 (would read as 100%), so pin it to a sane 5% flat rate.
  const tenor = await deploy("MockTenorRate_aave_v3_usdc_borrow", {
    contract: "MockOracle",
    from: deployer,
    args: [],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
    proxy: false,
  });

  const tenorContract = await ethers.getContractAt("MockOracle", tenor.address);
  const currentValue = await tenorContract.getRate();
  if (currentValue[0] !== FIVE_PCT_WAD) {
    const tx = await tenorContract.setValue(FIVE_PCT_WAD);
    await tx.wait();
    console.log(`  Seeded MockTenorRate flat rate → 5% (${FIVE_PCT_WAD})`);
  }
  // Fixed-slot attestation (E613). The wrapper freezes this at construction, so it must
  // be set BEFORE deploy-upgradable-wrapper wraps this mock.
  if (!(await tenorContract.isCompoundedTenorQuote())) {
    const tx = await tenorContract.setCompoundedQuote(true);
    await tx.wait();
    console.log(`  Seeded MockTenorRate isCompoundedTenorQuote → true (fixed slot, E613)`);
  }

  // Un-attested twin for the FLOATING-side wrapper (E614 rejects a compounded quote there).
  const tenorRaw = await deploy("MockTenorRateRaw_aave_v3_usdc_borrow", {
    contract: "MockOracle",
    from: deployer,
    args: [],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
    proxy: false,
  });
  const tenorRawContract = await ethers.getContractAt("MockOracle", tenorRaw.address);
  const rawValue = await tenorRawContract.getRate();
  if (rawValue[0] !== FIVE_PCT_WAD) {
    const tx = await tenorRawContract.setValue(FIVE_PCT_WAD);
    await tx.wait();
    console.log(`  Seeded MockTenorRateRaw flat rate → 5% (${FIVE_PCT_WAD})`);
  }

  // Static risk premium for both legs. StaticRiskPremiumOracle is immutable
  // (rate set in the constructor, getRate() always valid) — the dumbest feed
  // that satisfies the market-creation probe and buySwap's premium read.
  const staticPremium = await deploy("StaticRiskPremiumOracle_aave_v3_usdc_borrow", {
    contract: "StaticRiskPremiumOracle",
    from: deployer,
    args: [ethers.parseUnits("0.001", 18), 18, "Static 0.1% risk premium (Sepolia mock, Aave V3 USDC borrow)"],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
    proxy: false,
  });

  console.log(`✅ referenceRateOracle (mock cumulative): ${cumulative.address}`);
  console.log(`✅ baseSwapRate downstream (mock tenor, fixed):     ${tenor.address}`);
  console.log(`✅ baseSwapRate downstream (mock tenor, floating):  ${tenorRaw.address}`);
  console.log(`✅ riskPremiumOracle (static 0.1%, both legs):      ${staticPremium.address}`);
};

export default deploySepoliaMockBaseOracles;

deploySepoliaMockBaseOracles.tags = ["SepoliaMockBaseOracles"];

// Sepolia-only: these mocks stand in for a live Aave TWAR stack that can't be
// seeded on a testnet. Never deploy them on Base/mainnet (real oracles there).
deploySepoliaMockBaseOracles.skip = async (hre: HardhatRuntimeEnvironment) => {
  const chainId = Number(await hre.getChainId());
  return chainId !== chains.sepolia.id;
};
