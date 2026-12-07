import { HardhatRuntimeEnvironment } from "hardhat/types";
import { DeployFunction } from "hardhat-deploy/types";
import { AaveV3Base } from "@bgd-labs/aave-address-book";
import { keptOnLive } from "../../scripts/rateOrderBookDeployGuard";

const BASE_CHAIN_ID = 8453;
const SEPOLIA_CHAIN_ID = 11155111;
const LOCAL_CHAIN_ID = 31337;
/** Compound V3 cUSDCv3 on Base. */
const COMET_USDC_BASE = "0xb125E6687d4313864e53df431d5425969c15Eb2F";

/**
 * hardhat-deploy name of the Compound book's index source. Its own record, so the Base swap markets'
 * CumulativeIndexBorrowCompound_compound_v3_usdc_borrow stays as it is.
 */
export const ORDER_BOOK_COMPOUND_INDEX = "OrderBookIndexBorrowCompound_compound_v3_usdc_borrow";

/**
 * hardhat-deploy name of the Sepolia book's index source: a MockVolatileIndexSource, whose rate swings
 * between 2% and 18% a year by itself (closed form, no storage), so the book has something to trade with no
 * one feeding it, and nobody can move or roll it back.
 */
export const SEPOLIA_ORDER_BOOK_INDEX = "MockVolatileIndexSource_orderbook";

/**
 * Deploys the order books' own index sources from the current adapter code, before the books
 * (01_deploy_rate_order_book.ts) pin them. A book can never change its source, and the one the Base swap
 * markets use predates the fix that reports a failed Comet rate read as unavailable rather than as a valid
 * stale index. The Aave book keeps the swap markets' Aave adapter.
 *
 * Runs with the books (deploy/rateorderbook) on Base or a local fork of Base. On Base a deployed source is
 * kept (RATE_ORDER_BOOK_REPLACE replaces it; scripts/rateOrderBookDeployGuard.ts). On Sepolia it deploys
 * the self-driving mock index instead (SEPOLIA_ORDER_BOOK_INDEX).
 */
const deployOrderBookIndexSources: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const chainId = Number(await hre.getChainId());
  if (chainId === SEPOLIA_CHAIN_ID) return deploySepoliaIndexSource(hre);
  if (chainId !== BASE_CHAIN_ID) {
    const isBaseFork = chainId === LOCAL_CHAIN_ID && (await hre.ethers.provider.getCode(AaveV3Base.POOL)) !== "0x";
    if (!isBaseFork) {
      console.log(`⏭️  Order book index sources: Base or a local fork of Base only, skipping chainId ${chainId}`);
      return;
    }
    // Hardhat cannot execute calls at the fork block itself; one local block moves "latest" past it.
    await hre.network.provider.request({ method: "evm_mine", params: [] });
  }

  // On Base a deployed source stays: a new one would change the Compound books' constructor arguments.
  if (await keptOnLive(hre, chainId, ORDER_BOOK_COMPOUND_INDEX)) return;

  const { deployer } = await hre.getNamedAccounts();
  const result = await hre.deployments.deploy(ORDER_BOOK_COMPOUND_INDEX, {
    contract: "CumulativeIndexBorrowCompound",
    from: deployer,
    args: [COMET_USDC_BASE, "Compound V3 Base USDC borrow index (order books)"],
    log: true,
    autoMine: true,
  });

  const source = await hre.ethers.getContractAt(
    ["function getCumulativeIndex() view returns (uint256, bool)"],
    result.address,
  );
  const [index, valid] = await source.getCumulativeIndex();
  if (!valid || index === 0n) throw new Error(`${ORDER_BOOK_COMPOUND_INDEX} at ${result.address} reports no index`);
  console.log(`📈 ${ORDER_BOOK_COMPOUND_INDEX}: ${result.address}${result.newlyDeployed ? "" : " (reused)"}`);
};

async function deploySepoliaIndexSource(hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const result = await hre.deployments.deploy(SEPOLIA_ORDER_BOOK_INDEX, {
    contract: "MockVolatileIndexSource",
    from: deployer,
    // The book pins its source: a re-run must never swap the feed under a live book.
    skipIfAlreadyDeployed: true,
    log: true,
    autoMine: true,
    waitConfirmations: 2,
  });
  console.log(`📈 ${SEPOLIA_ORDER_BOOK_INDEX}: ${result.address}${result.newlyDeployed ? "" : " (reused)"}`);
}

export default deployOrderBookIndexSources;

deployOrderBookIndexSources.tags = ["OrderBookIndexSources", "RateOrderBook"];
