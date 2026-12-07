/**
 * The daily "up or down?" rate markets (RateUpDown, packages/hardhat/contracts/updown) the bet page offers (served at
 * /predict when NEXT_PUBLIC_BET_ENABLED=true, see betEnabled.ts).
 *
 * Each market is its own deployment and launches on its own. A market is listed on a chain once it is in
 * deployedContracts there AND its deployment block is known (`deployBlock`): "My bets" searches the wallet's BetPlaced
 * logs from that block, so an older unclaimed payout is never left off the list. Local chains (hardhat, 31337) search
 * from block 0. When a market goes live, add its block (deployments/<network>/<deploymentName>.json → receipt.blockNumber).
 *
 * Everything here is static (env + deployedContracts), so the server and the client agree on it.
 */
import type { Address } from "viem";
import { hardhat } from "viem/chains";
import deployedContracts from "~~/contracts/deployedContracts";
import { ChainWithAttributes, getTargetNetworks } from "~~/utils/scaffold-eth/networks";

export interface BetMarket {
  /** Deployment name in deployedContracts. */
  deploymentName: string;
  /** The stake token's ticker, used for copy until the token's own symbol() has loaded. */
  symbol: string;
  /** The rate the market bets on, as it reads in a sentence ("Will the … be higher …?"). */
  rateName: string;
  /** The block the market was deployed in, per chain id. */
  deployBlock: Partial<Record<number, bigint>>;
}

export const BET_MARKETS: readonly BetMarket[] = [
  {
    deploymentName: "RateUpDownUSDC",
    symbol: "USDC",
    rateName: "Aave USDC borrow rate",
    deployBlock: { 1: 26178289n, 11155111: 11900809n },
  },
  {
    deploymentName: "RateUpDownUSDT",
    symbol: "USDT",
    rateName: "Aave USDT borrow rate",
    deployBlock: { 1: 26178302n, 11155111: 11900813n },
  },
];

/** The market's address on `chainId`, or undefined when it is not deployed there. */
export const getBetMarketAddress = (chainId: number, name: string): Address | undefined =>
  // deployedContracts is typed per chain from what is deployed today; the markets are looked up by name before
  // their entries exist, so index it untyped (same as utils/fixedRateLoan/markets.ts).
  (deployedContracts as any)[chainId]?.[name]?.address as Address | undefined;

/** Where to start searching the market's logs on `chainId`; undefined when unknown. */
export const betMarketStartBlock = (market: BetMarket, chainId: number): bigint | undefined =>
  market.deployBlock[chainId] ?? (chainId === hardhat.id ? 0n : undefined);

/** The markets listed on `chainId`, in BET_MARKETS order. */
export const betMarketsOn = (chainId: number): BetMarket[] =>
  BET_MARKETS.filter(
    m => getBetMarketAddress(chainId, m.deploymentName) !== undefined && betMarketStartBlock(m, chainId) !== undefined,
  );

/**
 * The chain /bet reads and writes: the first enabled network with a listed market (the markets live on one chain,
 * Ethereum in production; the wallet is switched to it for every write). Undefined until a market is listed on an
 * enabled chain, in which case the bet page shows its "launch soon" empty state.
 */
export const BET_CHAIN: ChainWithAttributes | undefined = getTargetNetworks().find(n => betMarketsOn(n.id).length > 0);
