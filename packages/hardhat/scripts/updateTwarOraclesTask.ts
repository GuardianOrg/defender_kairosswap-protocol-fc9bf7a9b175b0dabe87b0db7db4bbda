import hre from "hardhat";

/**
 * Actual TWAR oracle update logic. Called by updateTwarOracles.ts after key decryption.
 * Can also be called directly on localhost:
 *   npx hardhat run scripts/updateTwarOraclesTask.ts --network localhost
 */
const TWAR_DEPLOYMENT_NAMES = [
  "TWAPOracle_compound_twar_oracle",
  "TWAPOracle_aave_twar_oracle",
  "TWAPOracle_morpho_cbbtc_twar_oracle",
  "TWAPOracle_morpho_eth_twar_oracle",
];

async function main() {
  const { deployer } = await hre.getNamedAccounts();
  console.log("🔄 Updating TWAR oracles with deployer:", deployer);

  let updated = 0;
  let skipped = 0;

  for (const name of TWAR_DEPLOYMENT_NAMES) {
    try {
      const deployment = await hre.deployments.get(name);
      const oracle = await hre.ethers.getContractAt("TWAPOracle", deployment.address);

      console.log(`  📡 ${name} @ ${deployment.address}`);

      const lastUpdate = await oracle.lastUpdate();
      const maxAge = await oracle.maxAgeSec();
      const now = BigInt(Math.floor(Date.now() / 1000));
      const age = now - lastUpdate;

      console.log(`     Last updated: ${age}s ago (max: ${maxAge}s) ${age > maxAge ? "⚠️ STALE" : "✅ fresh"}`);

      const tx = await oracle.updateTWAPRate();
      await tx.wait();
      console.log(`     ✅ Updated (tx: ${tx.hash})`);
      updated++;
    } catch (e: any) {
      if (e.message?.includes("No deployment found")) {
        console.log(`  ⏭️  ${name} — not deployed on this network, skipping`);
        skipped++;
      } else {
        console.error(`  ❌ ${name} — ${e.message?.slice(0, 200)}`);
      }
    }
  }

  console.log(`\n🎉 Done: ${updated} updated, ${skipped} skipped`);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
