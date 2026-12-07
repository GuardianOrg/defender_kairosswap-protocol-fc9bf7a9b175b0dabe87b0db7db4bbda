import { task, types } from "hardhat/config";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import { describeRevert } from "./createMarkets";
import { hardhatCmd, isAddress } from "./deployCreFundingFeed";
import { MAINNET_30D_PARAMS } from "./prodMarkets.config";

// Creates a CRE-priced SpotRate market pair on a SwapCore older than createMarket's
// buyRateLimitWad / capEarlyExitGain arguments (Sepolia's 2026-08-24 build), which create-markets
// cannot drive. It calls through the committed SwapCoreImpl ABI and refuses to run unless the
// proxy's live implementation is that artifact. Remove once Sepolia runs current SwapCore.
//
// Deploy the oracle stack first (feeds already reporting):
//   deploy-cre-feed-adapter --feed CreFundingFeed_<feed> --name <n>
//   deploy-upgradable-wrapper --kind rate --name <n> --downstream ChainlinkAdapter_<n> --owner <o>
//   deploy-upgradable-wrapper --kind tenor --convention spot --tenor <term s> --name <n>_<term>d
//     --downstream CreTenorPricingFeed_<feed> --owner <o>
//   deploy-risk-premium-wrappers --oracle CreTenorPricingFeed_<feed> --market-suffix <n>_<term>d
//     --tenor-days <term> --owner <o>
// then this task, then set-cre-checkpoint-target with the printed BUY_FIXED market ID.

const ERC1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const LEGACY_CREATE_MARKET_ARITY = 22;
const SPOT_RATE = 1;

async function resolve(hre: HardhatRuntimeEnvironment, ref: string, label: string): Promise<string> {
  if (isAddress(ref)) return hre.ethers.getAddress(ref);
  const dep = await hre.deployments.getOrNull(ref);
  if (!dep) throw new Error(`--${label} "${ref}" is not a 0x-address or a deployment on ${hre.network.name}`);
  return hre.ethers.getAddress(dep.address);
}

task("create-cre-legacy-market", "Create a CRE-priced SpotRate pair on a pre-buyRateLimit SwapCore (Sepolia)")
  .addParam("reference", "UpgradableRateOracle over the CRE hourly feed's ChainlinkAdapter", undefined, types.string)
  .addParam(
    "base",
    "UpgradableTenorRateOracle (SpotRate) over CreTenorPricingFeed; both base slots",
    undefined,
    types.string,
  )
  .addParam("premiumUp", "UpgradableSidedPremiumOracle, upper side (BUY_FIXED)", undefined, types.string)
  .addParam("premiumLo", "UpgradableSidedPremiumOracle, lower side (BUY_FLOATING)", undefined, types.string)
  .addOptionalParam("swapToken", "Swap token (6 decimals): 0x-address or deployment name", "MockERC20", types.string)
  .addFlag("dryRun", "Simulate createMarket and print the market IDs without sending")
  .setAction(async (args, hre) => {
    const params = MAINNET_30D_PARAMS;
    const { deployer } = await hre.getNamedAccounts();
    const signer = await hre.ethers.getSigner(deployer);
    const { parseUnits } = hre.ethers;

    const impl = await hre.deployments.getOrNull("SwapCoreImpl");
    const store = await hre.deployments.getOrNull("SwapCore");
    if (!impl || !store) throw new Error(`No SwapCore / SwapCoreImpl deployment on ${hre.network.name}`);
    const liveImpl = hre.ethers.getAddress(
      "0x" + (await hre.ethers.provider.getStorage(store.address, ERC1967_IMPLEMENTATION_SLOT)).slice(26),
    );
    if (liveImpl !== hre.ethers.getAddress(impl.address)) {
      throw new Error(`SwapCore runs ${liveImpl}, not the committed SwapCoreImpl ${impl.address}; its ABI is unknown`);
    }
    const swapCore = new hre.ethers.Contract(store.address, impl.abi, signer);
    if (swapCore.interface.getFunction("createMarket")!.inputs.length !== LEGACY_CREATE_MARKET_ARITY) {
      throw new Error("SwapCore's createMarket is not the legacy 22-argument form: use create-markets");
    }

    const reference = await resolve(hre, args.reference, "reference");
    const base = await resolve(hre, args.base, "base");
    const premiumUp = await resolve(hre, args.premiumUp, "premium-up");
    const premiumLo = await resolve(hre, args.premiumLo, "premium-lo");
    const swapToken = await resolve(hre, args.swapToken, "swap-token");

    // Slot checks createMarket cannot make: sides, terms, and one pricing feed behind all three.
    const baseWrapper = await hre.ethers.getContractAt("UpgradableTenorRateOracle", base);
    const up = await hre.ethers.getContractAt("UpgradableSidedPremiumOracle", premiumUp);
    const lo = await hre.ethers.getContractAt("UpgradableSidedPremiumOracle", premiumLo);
    if (!(await up.isUpperSide()) || (await lo.isUpperSide())) {
      throw new Error("--premium-up must be the upper-side wrapper and --premium-lo the lower-side one");
    }
    const term = BigInt(params.swapTerm);
    for (const [label, tenor] of [
      ["base", await baseWrapper.defaultTenorSeconds()],
      ["premium-up", await up.defaultTenorSeconds()],
      ["premium-lo", await lo.defaultTenorSeconds()],
    ] as const) {
      if (tenor !== term) throw new Error(`--${label} is anchored at ${tenor}s, the market term is ${term}s`);
    }
    const pricingFeed = await baseWrapper.downstream();
    if ((await up.downstream()) !== pricingFeed || (await lo.downstream()) !== pricingFeed) {
      throw new Error(`Base and premium wrappers read different feeds (base reads ${pricingFeed})`);
    }
    const referenceWrapper = await hre.ethers.getContractAt("UpgradableRateOracle", reference);
    const adapter = await hre.ethers.getContractAt("ChainlinkAdapter", await referenceWrapper.downstream());
    const hourlyFeed = await adapter.feed();

    const token = await hre.ethers.getContractAt("MockERC20", swapToken);
    if ((await token.decimals()) !== 6n) throw new Error("minCollateral is sized for a 6-decimal swap token");

    for (const id of (await swapCore.getAllMarketIds()) as string[]) {
      const m = await swapCore.markets(id);
      if (m.referenceRateOracle === reference && m.swapTerm === term && m.swapToken === swapToken) {
        console.log(`💤 A ${params.swapTerm / 86_400}d pair on ${reference} already exists: ${id}`);
        return;
      }
    }

    const createArgs = [
      reference,
      base,
      base,
      swapToken,
      parseUnits(params.leverageMultiplier, 18),
      params.swapTerm,
      parseUnits(params.utilFeeSlopeWad, 18),
      parseUnits(params.kinkUtilization, 18),
      parseUnits(params.maxKinkFeeWad, 18),
      params.earlyExitAllowed,
      parseUnits(params.earlyExitFee, 18),
      parseUnits(params.liquidationIncentive, 18),
      params.numBuckets,
      params.bucketInterval,
      premiumUp,
      premiumLo,
      params.lpWhitelistEnabled,
      BigInt(params.minCollateral),
      SPOT_RATE,
      hre.ethers.ZeroAddress, // expectedFeeToken: the fee must be off, see below
      0n, // maxFeeAmount
      BigInt((await hre.ethers.provider.getBlock("latest"))!.timestamp) + 3600n,
    ];
    const admin = await hre.ethers.getContractAt("Admin", (await hre.deployments.get("Admin")).address);
    if ((await admin.CREATE_MARKET_FEE_AMOUNT()) !== 0n) throw new Error("A market-creation fee is live; not handled");

    console.log(`🌐 ${hre.network.name} — deployer ${deployer}, SwapCore ${store.address} (impl ${liveImpl})`);
    console.log(`   reference ${reference} → adapter ${await adapter.getAddress()} → feed ${hourlyFeed}`);
    console.log(`   base      ${base} → ${pricingFeed}`);
    console.log(`   premiums  up ${premiumUp} / lo ${premiumLo} → ${pricingFeed}`);
    console.log(`   token     ${swapToken}, ${params.swapTerm / 86_400}d SpotRate, MAINNET_30D_PARAMS`);

    let ids: [string, string];
    try {
      ids = await swapCore.createMarket.staticCall(...createArgs);
    } catch (err) {
      throw new Error(`createMarket would revert: ${await describeRevert(hre, err)}`);
    }
    if (args.dryRun) {
      console.log(`🟡 DRY RUN — would create BUY_FIXED ${ids[0]}, BUY_FLOATING ${ids[1]}`);
      return;
    }

    const tx = await swapCore.createMarket(...createArgs);
    const receipt = await tx.wait();
    const all = (await swapCore.getAllMarketIds()) as string[];
    const [fixedId, floatingId] = all.slice(-2);
    console.log(`\n✅ Created in ${receipt?.hash}`);
    console.log(`   BUY_FIXED:    ${fixedId}`);
    console.log(`   BUY_FLOATING: ${floatingId}`);
    console.log(
      `   then: ${hardhatCmd(hre.network.name)} set-cre-checkpoint-target --network ${hre.network.name} ` +
        `--feed ${hourlyFeed} --market-id ${fixedId}`,
    );
  });
