import { task } from "hardhat/config";

task(
  "disable-market-fee",
  "Call Admin.disableMarketCreationFee() — sets CREATE_MARKET_FEE_AMOUNT=0 immediately (no timelock)",
)
  .addFlag("dryRun", "Print intended call without sending a transaction")
  .setAction(async ({ dryRun }, hre) => {
    const { deployer } = await hre.getNamedAccounts();
    const chainId = Number(await hre.getChainId());
    console.log(`🌐 Network: ${hre.network.name} (chainId ${chainId})`);
    console.log(`👤 Deployer: ${deployer}`);

    const adminDep = await hre.deployments.get("Admin");
    const admin = await hre.ethers.getContractAt("Admin", adminDep.address);

    const owner = await admin.owner();
    const feeAmountBefore = await admin.CREATE_MARKET_FEE_AMOUNT();
    const feeTokenBefore = await admin.CREATE_MARKET_FEE_TOKEN();
    console.log(`📋 Admin: ${adminDep.address}`);
    console.log(`   owner:       ${owner}`);
    console.log(`   fee amount:  ${feeAmountBefore.toString()}`);
    console.log(`   fee token:   ${feeTokenBefore}`);

    if (owner.toLowerCase() !== deployer.toLowerCase()) {
      throw new Error(`Deployer ${deployer} is not Admin owner ${owner} — cannot call disableMarketCreationFee`);
    }
    if (feeAmountBefore === 0n && feeTokenBefore === hre.ethers.ZeroAddress) {
      console.log("✅ Fee already disabled — nothing to do");
      return;
    }
    if (dryRun) {
      console.log("🟡 DRY RUN — would call admin.disableMarketCreationFee()");
      return;
    }

    console.log("📤 Sending disableMarketCreationFee()…");
    const tx = await admin.disableMarketCreationFee();
    console.log(`   tx: ${tx.hash}`);
    const rcpt = await tx.wait();
    console.log(`   mined in block ${rcpt?.blockNumber}`);

    const feeAmountAfter = await admin.CREATE_MARKET_FEE_AMOUNT();
    const feeTokenAfter = await admin.CREATE_MARKET_FEE_TOKEN();
    console.log(`✅ Fee disabled. amount=${feeAmountAfter.toString()} token=${feeTokenAfter}`);
  });
