import { task, types } from "hardhat/config";
import { parseUnits } from "ethers";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const PUBLIC_NETWORKS = new Set(["sepolia", "base", "baseSepolia", "mainnet"]);

const isAddress = (s: string): boolean => /^0x[a-fA-F0-9]{40}$/.test(s);

function parseAddressList(raw: string, label: string): string[] {
  const items = raw
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  if (items.length === 0) throw new Error(`--${label} must list at least one address`);
  for (const a of items) {
    if (!isAddress(a)) throw new Error(`--${label} contains an invalid address: ${a}`);
  }
  return items;
}

function parseDayList(raw: string, label: string): number[] {
  const items = raw
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);
  if (items.length === 0) throw new Error(`--${label} must list at least one tenor in days`);
  const days = items.map(s => {
    const n = Number(s);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`--${label} must be positive integer days (got "${s}")`);
    return n;
  });
  for (let i = 1; i < days.length; i++) {
    if (days[i] <= days[i - 1]) {
      throw new Error(`--${label} must be strictly ascending (got ${days.join(",")})`);
    }
  }
  return days;
}

function parseWad(raw: string, label: string): bigint {
  // Accept either a decimal string (e.g. "0.10") or a raw integer with WAD scale (e.g. "100000000000000000").
  if (/^\d+$/.test(raw)) return BigInt(raw);
  try {
    return parseUnits(raw, 18);
  } catch {
    throw new Error(`--${label} must be a decimal (e.g. "0.10") or integer WAD (got "${raw}")`);
  }
}

function requirePublicSigners(networkName: string, signers: string[]): void {
  if (!PUBLIC_NETWORKS.has(networkName)) return;
  // Defensive: refuse to deploy a prod oracle whose only signer is a hardhat
  // pre-funded test account. Catches a copy-paste gone wrong before it hits chain.
  const KNOWN_TEST_ADDRS = new Set(
    [
      "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266", // hardhat #0
      "0x70997970c51812dc3a010c7d01b50e0d17dc79c8", // hardhat #1
    ].map(a => a.toLowerCase()),
  );
  for (const s of signers) {
    if (KNOWN_TEST_ADDRS.has(s.toLowerCase())) {
      throw new Error(
        `Refusing to deploy on '${networkName}' with hardhat test signer ${s}. ` +
          "Pass real KMS-derived addresses via --signers.",
      );
    }
  }
}

async function ensureUndeployed(hre: HardhatRuntimeEnvironment, deploymentName: string, force: boolean): Promise<void> {
  let existing;
  try {
    existing = await hre.deployments.get(deploymentName);
  } catch {
    // hardhat-deploy throws when no deployment exists; that's the happy path.
    return;
  }

  if (!force) {
    throw new Error(
      `Deployment '${deploymentName}' already exists at ${existing.address} on ${hre.network.name}. ` +
        "Pick a different --name, or pass --force to delete the local artifact and redeploy a fresh contract.",
    );
  }

  // --force: drop the saved artifact so hardhat-deploy deploys a fresh contract
  // instead of no-op'ing when the constructor args/bytecode are unchanged.
  console.log(
    `⚠️  --force: overwriting existing ${deploymentName} (was ${existing.address} on ${hre.network.name}). ` +
      "The old contract stays on chain; only the local artifact is replaced.",
  );
  await hre.deployments.delete(deploymentName);
}

task(
  "deploy-risk-rate-oracle",
  "Deploy a RiskRateOracle (dual-sided premium store). Run once per family/category; pair with " +
    "deploy-risk-premium-wrappers per market.",
)
  .addParam("name", "Deployment-name suffix; final artifact is `RiskRateOracle_<name>`", undefined, types.string)
  .addParam("description", "Human-readable description stored on chain", undefined, types.string)
  .addParam(
    "signers",
    "Comma-separated authorized signer addresses (KMS-derived). Required on public networks.",
    undefined,
    types.string,
  )
  .addParam("requiredSignatures", "N-of-M threshold (must be ≤ signers count)", undefined, types.int)
  .addOptionalParam(
    "tenorBucketsDays",
    "Comma-separated tenor buckets in days (strictly ascending). MUST match the Victory lambda's " +
      "TENORS_DAYS exactly (packages/lambdas/pricing_oracle_victory/models/risk_premium.py) — " +
      "every postRiskPremiums call sends rates for all buckets in this order, so a mismatch reverts " +
      "every post. Do NOT deploy with this set until the lambda posts the same tenors. Default: 1,30,60,90,180,365.",
    "1,30,60,90,180,365",
    types.string,
  )
  .addOptionalParam(
    "maxAgeSec",
    "Staleness window before reads return invalid (≤ 3 days). Default: 86400",
    86_400,
    types.int,
  )
  .addOptionalParam("minUpdateIntervalSec", "Minimum seconds between posts. Default: 600 (10m)", 600, types.int)
  .addOptionalParam(
    "maxRateChangeWad",
    "Max delta per post vs the previous (decimal or WAD int). Default: 0.20 (20%)",
    "0.20",
    types.string,
  )
  .addOptionalParam(
    "minRateBoundWad",
    "Lower bound on a posted rate (decimal or WAD int). Default: 0.005 (50bp)",
    "0.005",
    types.string,
  )
  .addOptionalParam(
    "maxRateBoundWad",
    "Upper bound on a posted rate (decimal or WAD int). Default: 1.0 (100%)",
    "1.0",
    types.string,
  )
  .addOptionalParam(
    "absoluteMinRate",
    "Immutable floor on the bounds-change timelock (decimal or WAD int). Default: 0",
    "0",
    types.string,
  )
  .addOptionalParam(
    "absoluteMaxRate",
    "Immutable ceiling on the bounds-change timelock (decimal or WAD int). Default: 10.0 (1000%)",
    "10.0",
    types.string,
  )
  .addOptionalParam("pausable", "Allow owner to pause; renounceable (3-day timelock)", true, types.boolean)
  .addFlag(
    "force",
    "Overwrite an existing RiskRateOracle_<name> deployment: delete the local artifact and deploy a " +
      "fresh contract. Without it, an existing artifact aborts the run. The old contract stays on chain.",
  )
  .setAction(async (args, hre) => {
    const { deployer } = await hre.getNamedAccounts();
    const networkName = hre.network.name;
    const chainId = Number(await hre.getChainId());

    const signerList = parseAddressList(args.signers, "signers");
    requirePublicSigners(networkName, signerList);

    if (!Number.isInteger(args.requiredSignatures) || args.requiredSignatures <= 0) {
      throw new Error("--required-signatures must be a positive integer");
    }
    if (args.requiredSignatures > signerList.length) {
      throw new Error(
        `--required-signatures (${args.requiredSignatures}) exceeds --signers count (${signerList.length})`,
      );
    }

    const tenorDays = parseDayList(args.tenorBucketsDays, "tenor-buckets-days");
    const tenorBuckets = tenorDays.map(d => d * 86_400);

    const maxAgeSec = args.maxAgeSec;
    const minUpdateIntervalSec = args.minUpdateIntervalSec;
    if (!Number.isInteger(maxAgeSec) || maxAgeSec <= 0 || maxAgeSec > 3 * 24 * 3600) {
      throw new Error("--max-age-sec must be a positive integer ≤ 259200 (3 days)");
    }
    if (!Number.isInteger(minUpdateIntervalSec) || minUpdateIntervalSec <= 0) {
      throw new Error("--min-update-interval-sec must be a positive integer");
    }

    const maxRateChangeWad = parseWad(args.maxRateChangeWad, "max-rate-change-wad");
    const minRateBoundWad = parseWad(args.minRateBoundWad, "min-rate-bound-wad");
    const maxRateBoundWad = parseWad(args.maxRateBoundWad, "max-rate-bound-wad");
    const absoluteMinRate = parseWad(args.absoluteMinRate, "absolute-min-rate");
    const absoluteMaxRate = parseWad(args.absoluteMaxRate, "absolute-max-rate");

    if (maxRateBoundWad <= minRateBoundWad) throw new Error("max-rate-bound must be > min-rate-bound");
    if (absoluteMaxRate <= absoluteMinRate) throw new Error("absolute-max-rate must be > absolute-min-rate");
    if (minRateBoundWad < absoluteMinRate || maxRateBoundWad > absoluteMaxRate) {
      throw new Error("rate bounds must lie within [absoluteMinRate, absoluteMaxRate]");
    }
    if (maxRateChangeWad === 0n) throw new Error("max-rate-change-wad must be > 0");

    const deploymentName = `RiskRateOracle_${args.name}`;
    await ensureUndeployed(hre, deploymentName, args.force);

    console.log(`🌐 Network:  ${networkName} (chainId ${chainId})`);
    console.log(`👤 Deployer: ${deployer}`);
    console.log(`🚀 Deploying ${deploymentName}`);
    console.log(`   description:        ${args.description}`);
    console.log(`   tenor buckets (d):  ${tenorDays.join(", ")}`);
    console.log(`   signers:            ${signerList.join(", ")}`);
    console.log(`   threshold:          ${args.requiredSignatures}-of-${signerList.length}`);
    console.log(`   maxAgeSec:          ${maxAgeSec}`);
    console.log(`   minUpdateInterval:  ${minUpdateIntervalSec}s`);
    console.log(`   maxRateChange:      ${maxRateChangeWad}`);
    console.log(`   bounds:             [${minRateBoundWad}, ${maxRateBoundWad}]`);
    console.log(`   absolute bounds:    [${absoluteMinRate}, ${absoluteMaxRate}]`);
    console.log(`   pausable:           ${args.pausable}`);

    const deployment = await hre.deployments.deploy(deploymentName, {
      from: deployer,
      contract: "RiskRateOracle",
      args: [
        args.description,
        maxAgeSec,
        maxRateChangeWad,
        maxRateBoundWad,
        minRateBoundWad,
        absoluteMaxRate,
        absoluteMinRate,
        minUpdateIntervalSec,
        tenorBuckets,
        signerList,
        args.requiredSignatures,
        args.pausable,
      ],
      log: true,
      autoMine: true,
      waitConfirmations: 1,
      proxy: false,
    });

    console.log(`\n✅ Deployed ${deploymentName} at ${deployment.address}`);
    if (deployment.transactionHash) console.log(`   tx: ${deployment.transactionHash}`);
    console.log(`   Wire markets via: pnpm hardhat deploy-risk-premium-wrappers --oracle ${deploymentName} ...`);
  });
