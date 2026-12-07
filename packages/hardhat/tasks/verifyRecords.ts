import { task } from "hardhat/config";

/**
 * Verifies hardhat-deploy records on the network's explorer through hardhat-verify, which speaks Etherscan's
 * V2 API (hardhat-deploy's own etherscan-verify still calls the retired V1 endpoints). Constructor arguments and
 * linked libraries come from each record. An already verified contract is skipped; a failure is reported and the
 * rest still run. Publishes source: run it only when asked to.
 *
 *   npx hardhat verify-records --network sepolia --names SwapCoreImpl,Views
 */
task("verify-records", "Verify hardhat-deploy records on the explorer (Etherscan V2)")
  .addParam("names", "Comma-separated deployment names")
  .setAction(async ({ names }: { names: string }, hre) => {
    const failed: string[] = [];
    for (const name of names
      .split(",")
      .map(n => n.trim())
      .filter(Boolean)) {
      const record = await hre.deployments.getOrNull(name);
      if (!record) {
        console.log(`⏭️  ${name}: no record on ${hre.network.name}`);
        continue;
      }
      // The record's own source and contract, so a record named apart from its contract
      // (SwapCoreImpl, RateOrderBook_mock) or sharing bytecode with another resolves unambiguously.
      const target = record.metadata ? JSON.parse(record.metadata).settings?.compilationTarget : undefined;
      const [source, contractName] = target ? Object.entries(target)[0] : [];
      console.log(`🔍 ${name} (${record.address})`);
      try {
        await hre.run("verify:verify", {
          address: record.address,
          constructorArguments: record.args ?? [],
          libraries: record.libraries ?? {},
          contract: source ? `${source}:${contractName}` : undefined,
        });
      } catch (error) {
        const message = (error as Error).message;
        if (/already verified/i.test(message)) {
          console.log("   already verified");
          continue;
        }
        console.log(`⚠️  ${name}: ${message.split("\n")[0]}`);
        failed.push(name);
      }
    }
    if (failed.length) throw new Error(`Not verified: ${failed.join(", ")}`);
  });
