import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { RATE_UPDOWN_MARKETS, deployRateUpDownMarket } from "../../scripts/rateUpDownDeploy";

/**
 * RateUpDown USDT market: daily Up/Down rounds on the Aave V3 Ethereum USDT variable-borrow rate, staked in USDT.
 * Settings, per-network handling, read-back checks and the manual NEXT STEPS are in
 * scripts/rateUpDownDeploy.ts.
 *
 * deploy/updown is in no network's `deploy` paths (hardhat.config.ts), so ordinary deploys never load it. Run it by
 * tag, from packages/hardhat:
 *   mainnet:  [RATE_UPDOWN_OWNER_MAINNET=<Safe>] pnpm deploy:updown:usdt
 *             (prints the plan and stops; once it checks out, re-run with RATE_UPDOWN_NEW_MARKET_MAINNET=RateUpDownUSDT
 *             inline to create the market)
 *   dry run:  [RATE_UPDOWN_OWNER=<addr>] \
 *             pnpm run deploy --network sepolia|localhost --deploy-scripts deploy/updown --tags RateUpDownUSDT
 * (`pnpm run deploy`, not `pnpm deploy`: pnpm's built-in deploy command would take the arguments.)
 * Fees go to PROTOCOL_MULTISIG() of the network's Admin record, read when they are withdrawn; no env var sets it.
 *
 * It refuses to run without --tags: an untagged `--deploy-scripts deploy/updown` run would launch both markets.
 */
const deployRateUpDownUSDT: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  await deployRateUpDownMarket(hre, "USDT");
};

export default deployRateUpDownUSDT;

deployRateUpDownUSDT.tags = [RATE_UPDOWN_MARKETS.USDT.name];
// No `dependencies`: each market launches on its own schedule and only reads existing records.
