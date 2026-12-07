import { task, types } from "hardhat/config";
import { parseUnits, ZeroHash } from "ethers";
import { checkReceiverAuthArgs, ensureUndeployed, hardhatCmd, resolveOwner } from "./deployCreFundingFeed";

// CreTenorPricingFeed for a market's base-rate and premium slots:
//   1. deploy-cre-pricing-feed — the CRE receiver (point the pricing workflow's `receiver` at it). Off
//                                production it can start --unpinned; after `cre workflow deploy`, the
//                                owner pins the printed ID (queue/activateWorkflowIdChange)
//   2. (first report lands)    — the wrappers and createMarket probe valid readings
//   3. deploy-upgradable-wrapper --kind tenor --convention spot --tenor <term> --downstream <feed>
//      for both base-rate slots, and two UpgradableSidedPremiumOracles (upper for BUY_FIXED, lower for
//      BUY_FLOATING) at the same term for the premium slots

const DAY = 86_400;

task("deploy-cre-pricing-feed", "Deploy a CreTenorPricingFeed (CRE receiver for per-tenor centers and premiums)")
  .addParam("name", "Deployment-name suffix; artifact is `CreTenorPricingFeed_<name>`", undefined, types.string)
  .addParam("forwarder", "Chainlink forwarder for the target chain (CRE forwarder directory)", undefined, types.string)
  .addParam("description", "Oracle description, e.g. 'HL BTC funding pricing'", undefined, types.string)
  .addOptionalParam("tenorsDays", "Comma-separated tenors in days, ascending", "30,60,90", types.string)
  .addOptionalParam("workflowId", "bytes32 workflow ID reports must carry", ZeroHash, types.string)
  .addFlag(
    "unpinned",
    "Accept a zero workflow ID: any workflow's report passes until the owner pins one (mock forwarder, " +
      "or a feed deployed before its workflow); refused on production",
  )
  .addOptionalParam("maxAbsRate", "Largest |center| accepted, decimal fraction", "350.4", types.string)
  .addOptionalParam("maxPremium", "Largest premium accepted, decimal fraction (≤ 1)", "0.5", types.string)
  .addOptionalParam("maxAgeSec", "Seconds a report stays valid; the workflow reports hourly", 3 * 3600, types.int)
  .addOptionalParam("changeDelaySec", "Timelock on forwarder / workflow-ID changes", 2 * DAY, types.int)
  .addOptionalParam("owner", "Feed owner (governance); required on public networks", undefined, types.string)
  .setAction(async (args, hre) => {
    const { deployer } = await hre.getNamedAccounts();
    const networkName = hre.network.name;
    checkReceiverAuthArgs(networkName, args);

    const tenorsDays = String(args.tenorsDays)
      .split(",")
      .map(d => Number(d.trim()));
    if (tenorsDays.some((d, i) => !Number.isInteger(d) || d <= 0 || (i > 0 && d <= tenorsDays[i - 1]))) {
      throw new Error("--tenors-days must be ascending positive integers, e.g. 30,60,90");
    }
    const tenors = tenorsDays.map(d => BigInt(d * DAY));
    const maxAbsRateWad = parseUnits(args.maxAbsRate, 18);
    const maxPremiumWad = parseUnits(args.maxPremium, 18);
    if (maxAbsRateWad <= 0n) throw new Error("--max-abs-rate must be > 0");
    if (maxPremiumWad <= 0n || maxPremiumWad > 10n ** 18n) throw new Error("--max-premium must be in (0, 1]");
    if (!Number.isInteger(args.maxAgeSec) || args.maxAgeSec <= 0) throw new Error("--max-age-sec must be > 0");

    const owner = resolveOwner(networkName, deployer, args.owner);
    const deploymentName = `CreTenorPricingFeed_${args.name}`;
    await ensureUndeployed(hre, deploymentName);

    console.log(`🌐 ${networkName} (chainId ${await hre.getChainId()}) — deployer ${deployer}`);
    console.log(`🚀 ${deploymentName}`);
    console.log(`   forwarder:    ${args.forwarder}`);
    console.log(`   workflowId:   ${args.workflowId}${args.workflowId === ZeroHash ? " (UNPINNED)" : ""}`);
    console.log(`   tenors:       ${tenorsDays.join(", ")} days`);
    console.log(`   maxAbsRate:   ${args.maxAbsRate}, maxPremium: ${args.maxPremium}, maxAge: ${args.maxAgeSec}s`);
    console.log(`   changeDelay:  ${args.changeDelaySec}s`);
    console.log(`   owner:        ${owner}${owner === deployer ? " (deployer)" : ""}`);

    const deployment = await hre.deployments.deploy(deploymentName, {
      from: deployer,
      contract: "CreTenorPricingFeed",
      args: [
        args.forwarder,
        args.workflowId,
        tenors,
        maxAbsRateWad,
        maxPremiumWad,
        args.maxAgeSec,
        args.changeDelaySec,
        args.description,
        owner,
      ],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
      proxy: false,
    });

    console.log(`\n✅ ${deploymentName} at ${deployment.address}`);
    console.log(`   Set "receiver": "${deployment.address}" in the pricing workflow's target config, deliver a`);
    console.log(
      `   first report, then: ${hardhatCmd(networkName)} deploy-upgradable-wrapper --network ${networkName} ` +
        `--kind tenor --convention spot --tenor <term seconds> --name ${args.name} --downstream ${deploymentName}`,
    );
  });
