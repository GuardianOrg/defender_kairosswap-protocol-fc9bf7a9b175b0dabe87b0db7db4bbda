import { Contract, type Provider } from "ethers";

const YEAR = 365 * 24 * 3600;
/** Compound V3 cUSDCv3 on Base. */
export const COMET_USDC_BASE = "0xb125E6687d4313864e53df431d5425969c15Eb2F";
/** Aave V3's pool on Base, and USDC there (@bgd-labs/aave-address-book's AaveV3Base). */
export const AAVE_V3_POOL_BASE = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5";
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

type Block = { number: number; timestamp: number };
/** A cumulative book's floating leg at a block: its index and the annual borrow rate then, decimal. */
export type IndexRead = { index: bigint; spot: number };
export type IndexReader = (block: Block) => Promise<IndexRead>;

/**
 * Reads the borrow index a cumulative book tracks, at any block an archive node (or a fork of one)
 * serves, straight from the lending market: the book's index source reads the same values.
 */
export async function indexReader(provider: Provider, book: "aave" | "compound"): Promise<IndexReader> {
  return book === "compound" ? compoundReader(provider) : aaveReader(provider);
}

/** The variable borrow index, as CumulativeIndexBorrowAave reads it while the reserve has debt (always, for USDC). */
async function aaveReader(provider: Provider): Promise<IndexReader> {
  const pool = new Contract(
    AAVE_V3_POOL_BASE,
    [
      "function getReserveNormalizedVariableDebt(address) view returns (uint256)",
      "function getReserveData(address) view returns (tuple(tuple(uint256 data) configuration, uint128 liquidityIndex, uint128 currentLiquidityRate, uint128 variableBorrowIndex, uint128 currentVariableBorrowRate, uint128 currentStableBorrowRate, uint40 lastUpdateTimestamp, uint16 id, address aTokenAddress, address stableDebtTokenAddress, address variableDebtTokenAddress, address interestRateStrategyAddress, uint128 accruedToTreasury, uint128 unbacked, uint128 isolationModeTotalDebt))",
    ],
    provider,
  );
  const asset = USDC_BASE;
  return async ({ number: blockTag }) => {
    const [index, reserve] = await Promise.all([
      pool.getReserveNormalizedVariableDebt(asset, { blockTag }),
      pool.getReserveData(asset, { blockTag }),
    ]);
    return { index: BigInt(index), spot: Number(reserve.currentVariableBorrowRate) / 1e27 };
  };
}

/** The base borrow index projected to the block at the current rate, as CumulativeIndexBorrowCompound does. */
async function compoundReader(provider: Provider): Promise<IndexReader> {
  const comet = new Contract(
    COMET_USDC_BASE,
    [
      "function totalsBasic() view returns (tuple(uint64 baseSupplyIndex, uint64 baseBorrowIndex, uint64 trackingSupplyIndex, uint64 trackingBorrowIndex, uint104 totalSupplyBase, uint104 totalBorrowBase, uint40 lastAccrualTime, uint8 pauseFlags))",
      "function getUtilization() view returns (uint256)",
      "function getBorrowRate(uint256) view returns (uint64)",
    ],
    provider,
  );
  return async ({ number: blockTag, timestamp }) => {
    const [totals, utilization] = await Promise.all([
      comet.totalsBasic({ blockTag }),
      comet.getUtilization({ blockTag }),
    ]);
    const rate = BigInt(await comet.getBorrowRate(utilization, { blockTag }));
    const stored = BigInt(totals.baseBorrowIndex);
    const elapsed = BigInt(Math.max(0, timestamp - Number(totals.lastAccrualTime)));
    return { index: stored + (stored * rate * elapsed) / 10n ** 18n, spot: (Number(rate) * YEAR) / 1e18 };
  };
}

/**
 * The last block at or before `t`, by binary search. Blocks are at least a second apart, so the block at
 * `t` is no further back than the seconds since it.
 */
export async function blockAtOrBefore(provider: Provider, t: number, latest: Block): Promise<Block> {
  if (latest.timestamp <= t) return latest;
  let lo = Math.max(0, latest.number - (latest.timestamp - t));
  let hi = latest.number;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const block = await provider.getBlock(mid);
    if (!block) throw new Error(`getBlock(${mid}) returned nothing`);
    if (block.timestamp <= t) lo = mid;
    else hi = mid - 1;
  }
  const block = await provider.getBlock(lo);
  if (!block) throw new Error(`getBlock(${lo}) returned nothing`);
  return { number: block.number, timestamp: block.timestamp };
}
