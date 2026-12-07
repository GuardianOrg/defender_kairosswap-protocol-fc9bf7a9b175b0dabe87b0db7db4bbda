import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { AaveV3Ethereum } from "@bgd-labs/aave-address-book";

/** Uniswap Permit2 — same address on every chain. */
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

/**
 * Deploys AaveFixedRateLoanRouter (contracts/fixedrate) — the one-transaction "supply collateral + borrow on
 * Aave + buy the matching Kairos BUY_FIXED swap" entry point behind the /borrow page.
 *
 * Mainnet only: it is the only chain whose Kairos Aave borrow-index markets settle in the real reserve token
 * (Base's use mock tokens). Each borrow asset is pinned to the reference oracle every tenor of its markets
 * shares; the constructor re-checks that oracle's aavePool()/asset() against the pool, so a mismatched record
 * fails the deploy instead of shipping. A new reference oracle means redeploying the router.
 *
 * After deploying: verify on Etherscan (it doubles as the bytecode-freshness check — tasks/lessons.md), then
 * regenerate the frontend ABIs (generateTsAbis) so deployedContracts[1] carries AaveFixedRateLoanRouter — the
 * /borrow page stays disabled until it does.
 */
const deployAaveFixedRateLoanRouter: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const chainId = Number(await hre.getChainId());
  if (chainId !== 1) {
    console.log(`⏭️  AaveFixedRateLoanRouter: mainnet only, skipping chainId ${chainId}`);
    return;
  }

  const { deployer } = await hre.getNamedAccounts();
  const { deploy, get } = hre.deployments;

  const swapCore = await get("SwapCore");
  const usdcIndex = await get("CumulativeIndexBorrowAave_aave_v3_usdc_borrow");
  const usdtIndex = await get("CumulativeIndexBorrowAave_aave_v3_usdt_borrow");

  const borrowAssets = [AaveV3Ethereum.ASSETS.USDC.UNDERLYING, AaveV3Ethereum.ASSETS.USDT.UNDERLYING];
  const referenceOracles = [usdcIndex.address, usdtIndex.address];

  console.log("🚀 Deploying AaveFixedRateLoanRouter...");
  console.log("   SwapCore (store):", swapCore.address);
  console.log("   Aave V3 Pool:    ", AaveV3Ethereum.POOL);
  console.log("   USDC index:      ", usdcIndex.address);
  console.log("   USDT index:      ", usdtIndex.address);

  await deploy("AaveFixedRateLoanRouter", {
    from: deployer,
    args: [
      swapCore.address,
      AaveV3Ethereum.POOL,
      AaveV3Ethereum.ASSETS.WETH.UNDERLYING,
      PERMIT2,
      borrowAssets,
      referenceOracles,
    ],
    log: true,
    autoMine: true,
    waitConfirmations: 1,
  });
};

export default deployAaveFixedRateLoanRouter;

deployAaveFixedRateLoanRouter.tags = ["AaveFixedRateLoanRouter"];
// No `dependencies`: a tagged run would execute the SwapCore scripts too, and mainnet's SwapCore source has moved
// on since its deploy (deployments/mainnet/PROVENANCE.md), so they could redeploy core. The router only reads the
// existing SwapCore / oracle records. Run with: pnpm deploy --network mainnet --tags AaveFixedRateLoanRouter
