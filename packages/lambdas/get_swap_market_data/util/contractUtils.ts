import { createPublicClient, fallback, http, formatUnits, parseAbi } from "viem";
import { mainnet, sepolia, base, arbitrum, optimism } from "viem/chains";
import { pickHealthyRpcUrl, resolveRpcUrls, assertViewsBoundToCore } from "../../shared";
import { IndexSource, MarketData, SwapCoreContract } from "../types";
import { NETWORK_CONFIGS, VIEWS_CONTRACTS } from "../constants";
import logger from "./logger";

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000" as const;

// ─── ABIs ────────────────────────────────────────────────────────────────────
// SwapCore Market struct + getAllMarketIds — mirror of
// packages/indexer/abis/SwapCoreAbi.ts. Sync after each SwapCore redeploy.
// Field order is load-bearing: viem decodes the tuple by position.
const SWAP_CORE_ABI = [
  {
    inputs: [],
    name: "getAllMarketIds",
    outputs: [{ internalType: "bytes32[]", name: "", type: "bytes32[]" }],
    stateMutability: "view",
    type: "function",
  },
  {
    inputs: [{ internalType: "bytes32", name: "", type: "bytes32" }],
    name: "markets",
    outputs: [
      { internalType: "address", name: "baseSwapRateOracle", type: "address" },
      { internalType: "address", name: "referenceRateOracle", type: "address" },
      { internalType: "address", name: "swapToken", type: "address" },
      { internalType: "uint64", name: "leverageMultiplier", type: "uint64" },
      { internalType: "uint32", name: "swapTerm", type: "uint32" },
      { internalType: "uint8", name: "rateType", type: "uint8" },
      { internalType: "uint32", name: "numBuckets", type: "uint32" },
      { internalType: "bool", name: "exists", type: "bool" },
      { internalType: "bytes32", name: "correspondingMarketId", type: "bytes32" },
      {
        components: [
          { internalType: "uint256", name: "totalShares", type: "uint256" },
          { internalType: "uint256", name: "totalCollateral", type: "uint256" },
          { internalType: "uint256", name: "lockedCollateral", type: "uint256" },
        ],
        internalType: "struct Types.Pool",
        name: "pool",
        type: "tuple",
      },
      { internalType: "uint256", name: "utilFeeSlopeWad", type: "uint256" },
      { internalType: "uint256", name: "kinkUtilization", type: "uint256" },
      { internalType: "uint256", name: "maxKinkFeeWad", type: "uint256" },
      { internalType: "bool", name: "earlyExitAllowed", type: "bool" },
      { internalType: "uint256", name: "earlyExitFee", type: "uint256" },
      { internalType: "uint256", name: "liquidationIncentive", type: "uint256" },
      { internalType: "bool", name: "terminated", type: "bool" },
      { internalType: "address", name: "marketOwner", type: "address" },
      { internalType: "uint32", name: "bucketInterval", type: "uint32" },
      { internalType: "address", name: "riskPremiumOracle", type: "address" },
      { internalType: "bool", name: "lpWhitelistEnabled", type: "bool" },
      { internalType: "uint88", name: "minCollateral", type: "uint88" },
    ],
    stateMutability: "view",
    type: "function",
  },
  // Canonical accessor for pool metrics — the auto-generated `markets()` getter
  // returns 0s for the embedded Pool struct (stale indices), so we read via this
  // explicit helper instead.
  {
    inputs: [{ internalType: "bytes32", name: "marketId", type: "bytes32" }],
    name: "getPoolMetrics",
    outputs: [
      { internalType: "uint256", name: "totalShares", type: "uint256" },
      { internalType: "uint256", name: "totalCollateral", type: "uint256" },
      { internalType: "uint256", name: "lockedCollateral", type: "uint256" },
    ],
    stateMutability: "view",
    type: "function",
  },
  // Mapping getter: pool collateral that's currently NOT locked into active
  // swaps (i.e., capacity available for new buys). Input to
  // calculateAvailableLiquidity.
  {
    inputs: [{ internalType: "bytes32", name: "", type: "bytes32" }],
    name: "totalLPAvailableCollateral",
    outputs: [{ internalType: "uint256", name: "", type: "uint256" }],
    stateMutability: "view",
    type: "function",
  },
  // A reference oracle's recorded index state; only `convention` (Types.RateConvention) is used.
  {
    inputs: [{ internalType: "address", name: "oracle", type: "address" }],
    name: "getOracleIndexData",
    outputs: [
      { internalType: "uint256", name: "currentIndex", type: "uint256" },
      { internalType: "uint256", name: "lastUpdate", type: "uint256" },
      { internalType: "enum Types.RateConvention", name: "convention", type: "uint8" },
      { internalType: "int256", name: "cumulativeRateTime", type: "int256" },
    ],
    stateMutability: "view",
    type: "function",
  },
] as const;

// Types.RateConvention.Cumulative: the oracle exposes getCumulativeIndex().
const CUMULATIVE_CONVENTION = 0;

// Views.viewCurrentReferenceRate is the reference rate of a spot-rate market (SpotRate,
// SpotCompoundRate), which ignores `windowSeconds`. A cumulative market's rate is read from its
// oracle's live index instead (liveIndexRates): Views derives that one from SwapCore's recorded
// index snapshots, so a spike between two snapshots is averaged over the whole gap. Returns WAD.
const VIEWS_ABI = parseAbi([
  // The SwapCore this Views reads from — asserted against the target SwapCore at runtime.
  "function core() external view returns (address)",
  "function viewCurrentReferenceRate(bytes32 marketId, uint256 windowSeconds) external view returns (int256 rateWad, bool isValid)",
]);

const TENOR_ORACLE_ABI = parseAbi([
  "function getRateByTenor(uint256 tenorSeconds) external view returns (int256 rate, bool isValid)",
]);

// Risk premium oracle is a market-specific wrapper around a downstream curve;
// each market's wrapper resolves its tenor/side internally, so the lambda
// just calls getRate() once per market.
const PREMIUM_ORACLE_ABI = parseAbi([
  "function getRate() external view returns (int256 rate, bool isValid)",
]);

// ICumulativeIndexSource (contracts/rateorderbook/interfaces/ICumulativeIndexSource.sol).
const INDEX_SOURCE_ABI = parseAbi([
  "function getCumulativeIndex() external view returns (uint256 cumulativeIndex, bool isValid)",
]);

// IFundingIndexSource (contracts/rateorderbook/interfaces/IFundingIndexSource.sol).
const FUNDING_SOURCE_ABI = parseAbi([
  "function latestFundingHour() external view returns (uint256)",
  "function cumulativeFundingAt(uint256 hour) external view returns (int256 cumulative, bool available)",
]);

const MULTICALL3_ABI = parseAbi([
  "function getCurrentBlockTimestamp() external view returns (uint256 timestamp)",
]);

// IOracleMetadata.decimals() — every Kairos oracle exposes it; convention is WAD (18)
// but we read it defensively rather than assume.
const ORACLE_METADATA_ABI = parseAbi(["function decimals() external view returns (uint8)"]);

// ─── Chain mapping ───────────────────────────────────────────────────────────
const CHAIN_MAP = {
  mainnet,
  sepolia,
  base,
  arbitrum,
  optimism,
} as const;

async function createClient(network: string) {
  const config = NETWORK_CONFIGS[network];
  if (!config) throw new Error(`Unsupported network: ${network}`);

  const chain = CHAIN_MAP[network as keyof typeof CHAIN_MAP];
  if (!chain) throw new Error(`Chain not found for network: ${network}`);

  // The probe picks the healthiest tier (and notifies Slack on degradation),
  // but a flapping provider can pass the lightweight eth_blockNumber probe and
  // still time out on real reads. fallback() re-routes each failing request to
  // the remaining lower tiers instead of failing the whole run.
  const { tier } = await pickHealthyRpcUrl(network);
  const urls = resolveRpcUrls(network).slice(tier);
  return createPublicClient({
    chain,
    // batch: true coalesces any residual standalone calls (e.g. getAllMarketIds)
    // into a single JSON-RPC batch request. The bulk of reads go through
    // multicall below; this just mops up the rest.
    // batch.batchSize bounds one JSON-RPC array to 20 calls: QuikNode counts every element against
    // its per-second cap, so an unbounded batch is a single-instant burst. retryDelay 600ms (viem
    // doubles it per attempt) moves a 429 retry into a later throttle window instead of the same one.
    transport: fallback(
      urls.map((url) =>
        http(url, { timeout: 6000, batch: { batchSize: 20, wait: 16 }, retryCount: 2, retryDelay: 600 }),
      ),
    ),
  });
}

type PublicClientType = Awaited<ReturnType<typeof createClient>>;

// ─── Oracle decimals cache ───────────────────────────────────────────────────
// Decimals are immutable per oracle. Populated in batch (see fetchAllMarketData)
// and read synchronously here. Defaults to 18 when an address was never resolved.
const decimalsCache = new Map<string, number>();
// A reference oracle's RateConvention, which SwapCore fixes at its first use. Keyed like decimalsCache.
const conventionCache = new Map<string, number>();

function decimalsKey(network: string, address: `0x${string}`): string {
  return `${network}:${address.toLowerCase()}`;
}

function getCachedDecimals(network: string, address: `0x${string}`): number {
  return decimalsCache.get(decimalsKey(network, address)) ?? 18;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
// The window a cumulative index's rate is measured over (liveIndexRates): short enough to be a
// spot-like display rate, matching the frontend's useCurrentReferenceRate default. Views takes it
// too, and spot oracles ignore it.
const REFERENCE_RATE_WINDOW_SEC = 15n * 60n;

// Mirrors SwapFormulas.calculateAvailableLiquidity (and the frontend's
// utils/swapMarkets `calculateAvailableLiquidity`). Computes the pool's
// notional swap capacity at the given base rate / term / leverage.
const SECONDS_IN_YEAR_WAD = 31_536_000n;
const MIN_RATE_WAD = 10n ** 14n;
function calculateAvailableLiquidity(
  poolCollateral: bigint,
  baseRateWad: bigint,
  termSeconds: bigint,
  leverageMultiplierWad: bigint,
): bigint {
  if (poolCollateral === 0n || termSeconds === 0n) return 0n;
  const absRate = baseRateWad < 0n ? -baseRateWad : baseRateWad;
  const effectiveRate = absRate < MIN_RATE_WAD ? MIN_RATE_WAD : absRate;
  const numerator = (poolCollateral * leverageMultiplierWad) / effectiveRate;
  return (numerator * SECONDS_IN_YEAR_WAD) / termSeconds;
}

// ─── Reads ───────────────────────────────────────────────────────────────────

/**
 * Fetches all market IDs from a SwapCore contract. Internal helper — takes the
 * per-network client so we don't re-run RPC health probes (pickHealthyRpcUrl)
 * per call. Not exported: the only public entry point is fetchAllMarketData.
 */
async function fetchMarketIds(
  client: PublicClientType,
  contract: SwapCoreContract,
): Promise<string[]> {
  const marketIds = await client.readContract({
    address: contract.address as `0x${string}`,
    abi: SWAP_CORE_ABI,
    functionName: "getAllMarketIds",
  });

  return marketIds.map((id) => {
    const hexId = id.startsWith("0x") ? id.slice(2) : id;
    return `0x${hexId.padStart(64, "0")}`;
  });
}

// Per-market state decoded from the Phase A multicall, carried into Phase B.
interface ResolvedMarket {
  marketId: `0x${string}`;
  baseSwapRateOracle: `0x${string}`;
  referenceRateOracle: `0x${string}`;
  swapToken: `0x${string}`;
  riskPremiumOracle: `0x${string}`;
  hasRiskPremium: boolean;
  leverageMultiplier: bigint;
  swapTerm: number;
  rateType: number;
  lpCollateralRaw: bigint;
  totalLpAvailable: bigint;
  refRateWad: bigint;
  refValid: boolean;
}

/**
 * Fetches market data for every market on a SwapCore contract via batched
 * multicalls instead of ~7-9 sequential reads per market.
 *
 *   Phase A — reads that depend only on marketId (markets, getPoolMetrics,
 *             totalLPAvailableCollateral, viewCurrentReferenceRate).
 *   Phase B — reads that depend on Phase A's decoded oracle addresses /
 *             swapTerm (getRateByTenor, getRate, and decimals() and the
 *             reference oracle's convention for any address not already cached).
 *   Phase C — cumulative reference oracles only: their index at the head and
 *             REFERENCE_RATE_WINDOW_SEC back (liveIndexRates), which replaces
 *             Views' snapshot-derived rate for those markets.
 *
 * Both use allowFailure so a single bad market/oracle is skipped rather than
 * failing the whole batch. Returns one row per surviving market, with `tenor`
 * = the market's own `swapTerm`. The risk-premium oracle is a per-market
 * wrapper that resolves tenor/side internally, so it's a single getRate().
 */
export async function fetchAllMarketData(contract: SwapCoreContract): Promise<MarketData[]> {
  try {
    logger(`Fetching market data for ${contract.network}...`, "info");

    const client = await createClient(contract.network);

    const chain = client.chain;
    if (!chain?.contracts?.multicall3) {
      logger(
        `No Multicall3 configured for ${contract.network} — skipping (cannot batch reads)`,
        "warn",
      );
      return [];
    }

    const viewsAddress = VIEWS_CONTRACTS[contract.network];
    if (!viewsAddress) {
      logger(`No Views contract configured for ${contract.network} — skipping all markets`, "warn");
      return [];
    }

    // Fail loud if this Views is bound to a different SwapCore than the one we read
    // pool/market state from. A redeploy that re-points SwapCore but not Views would
    // otherwise return frozen data from an orphaned deployment. Throw → surfaced as an
    // error by fetchAllMarketData's outer catch instead of silently serving stale rows.
    const boundCore = await client.readContract({
      address: viewsAddress as `0x${string}`,
      abi: VIEWS_ABI,
      functionName: "core",
    });
    assertViewsBoundToCore(contract.network, contract.address, boundCore as string);

    const marketIds = await fetchMarketIds(client, contract);
    logger(`Found ${marketIds.length} markets on ${contract.network}`, "info");
    if (marketIds.length === 0) return [];

    const failedMarkets: string[] = [];
    const swapCore = contract.address as `0x${string}`;

    // ── Phase A: 4 reads per market, all keyed on marketId ──────────────────
    const phaseACalls = marketIds.flatMap((marketId) => [
      { address: swapCore, abi: SWAP_CORE_ABI, functionName: "markets", args: [marketId] },
      { address: swapCore, abi: SWAP_CORE_ABI, functionName: "getPoolMetrics", args: [marketId] },
      {
        address: swapCore,
        abi: SWAP_CORE_ABI,
        functionName: "totalLPAvailableCollateral",
        args: [marketId],
      },
      {
        address: viewsAddress as `0x${string}`,
        abi: VIEWS_ABI,
        functionName: "viewCurrentReferenceRate",
        args: [marketId, REFERENCE_RATE_WINDOW_SEC],
      },
    ]);
    // viem auto-chunks these calls by calldata size (batchSize, default 1024B)
    // into multiple aggregate3 eth_calls and runs them via Promise.allSettled.
    // With allowFailure, a rejected chunk (gas / response-size / RPC error)
    // degrades to per-call { status: "failure" } rather than throwing — so a
    // large market set is bounded automatically and one bad chunk can't wipe
    // the whole network; the per-market skip logic below handles the failures.
    const phaseA = await client.multicall({ contracts: phaseACalls as any, allowFailure: true });

    // Decode Phase A. Any of the four reads failing skips the whole market —
    // mirrors the old per-read throw behavior. Reference-rate *invalidity*
    // (vs. read failure) is non-fatal: the row is kept with a NULL rate.
    // Rates are signed, so 0 must never stand in for "no data".
    const resolved: ResolvedMarket[] = [];
    for (let i = 0; i < marketIds.length; i++) {
      const marketId = marketIds[i] as `0x${string}`;
      const marketsRes = phaseA[i * 4];
      const poolMetricsRes = phaseA[i * 4 + 1];
      const availRes = phaseA[i * 4 + 2];
      const refRes = phaseA[i * 4 + 3];

      if (marketsRes.status !== "success") {
        failedMarkets.push(`${marketId}: markets() failed: ${marketsRes.error}`);
        continue;
      }
      if (poolMetricsRes.status !== "success") {
        failedMarkets.push(`${marketId}: getPoolMetrics() failed: ${poolMetricsRes.error}`);
        continue;
      }
      if (availRes.status !== "success") {
        failedMarkets.push(
          `${marketId}: totalLPAvailableCollateral() failed: ${availRes.error}`,
        );
        continue;
      }
      if (refRes.status !== "success") {
        failedMarkets.push(`${marketId}: viewCurrentReferenceRate() failed: ${refRes.error}`);
        continue;
      }

      // Tuple decode by position — matches the Market struct ABI above.
      const marketArray = marketsRes.result as unknown as readonly any[];
      const baseSwapRateOracle = marketArray[0] as `0x${string}`;
      const referenceRateOracle = marketArray[1] as `0x${string}`;
      const swapToken = marketArray[2] as `0x${string}`;
      const leverageMultiplier = marketArray[3] as bigint; // uint64, WAD-scaled
      const swapTerm = Number(marketArray[4]); // uint32 seconds — canonical tenor
      const rateType = Number(marketArray[5]); // 0 = BUY_FIXED, 1 = BUY_FLOATING
      const riskPremiumOracle = marketArray[19] as `0x${string}`;

      // SwapCore validates baseSwapRateOracle at creation, so this shouldn't
      // trip in practice — but skip rather than emit bad data.
      if (!baseSwapRateOracle || baseSwapRateOracle.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
        logger(
          `Market ${marketId} on ${contract.network} has zero baseSwapRateOracle — skipping`,
          "warn",
        );
        continue;
      }

      const [refRateWad, refValid] = refRes.result as readonly [bigint, boolean];
      if (!refValid) {
        logger(`Invalid reference rate for ${marketId} on ${contract.network}`, "warn");
      }

      resolved.push({
        marketId,
        baseSwapRateOracle,
        referenceRateOracle,
        swapToken,
        riskPremiumOracle,
        hasRiskPremium:
          !!riskPremiumOracle && riskPremiumOracle.toLowerCase() !== ZERO_ADDRESS.toLowerCase(),
        leverageMultiplier,
        swapTerm,
        rateType,
        lpCollateralRaw: (poolMetricsRes.result as readonly bigint[])[1], // totalCollateral
        totalLpAvailable: availRes.result as bigint,
        refRateWad,
        refValid,
      });
    }

    // ── Phase B: reads that need Phase A's oracle addresses / swapTerm ──────
    // Layout: [baseRate per market] ++ [premium per premium-market] ++
    //         [decimals per uncached address] ++ [convention per uncached reference oracle].
    const baseRateCalls = resolved.map((m) => ({
      address: m.baseSwapRateOracle,
      abi: TENOR_ORACLE_ABI,
      functionName: "getRateByTenor",
      args: [BigInt(m.swapTerm)],
    }));

    const premiumResolvedIdx: number[] = [];
    const premiumCalls = resolved.flatMap((m, idx) => {
      if (!m.hasRiskPremium) return [];
      premiumResolvedIdx.push(idx);
      return [{ address: m.riskPremiumOracle, abi: PREMIUM_ORACLE_ABI, functionName: "getRate" }];
    });

    // Decimals are immutable per address; only fetch ones not already cached
    // (cache persists across markets and warm invocations).
    const decimalsAddresses: `0x${string}`[] = [];
    const seen = new Set<string>();
    const queueDecimals = (addr: `0x${string}`) => {
      const key = decimalsKey(contract.network, addr);
      if (decimalsCache.has(key) || seen.has(key)) return;
      seen.add(key);
      decimalsAddresses.push(addr);
    };
    for (const m of resolved) {
      queueDecimals(m.baseSwapRateOracle);
      queueDecimals(m.swapToken);
      if (m.hasRiskPremium) queueDecimals(m.riskPremiumOracle);
    }
    const decimalsCalls = decimalsAddresses.map((addr) => ({
      address: addr,
      abi: ORACLE_METADATA_ABI,
      functionName: "decimals",
    }));

    // Every market of a pair shares its reference oracle, so each is looked up once.
    const conventionAddresses = [
      ...new Set(
        resolved
          .map((m) => m.referenceRateOracle)
          .filter((addr) => !conventionCache.has(decimalsKey(contract.network, addr))),
      ),
    ];
    const conventionCalls = conventionAddresses.map((addr) => ({
      address: swapCore,
      abi: SWAP_CORE_ABI,
      functionName: "getOracleIndexData",
      args: [addr],
    }));

    const phaseBCalls = [...baseRateCalls, ...premiumCalls, ...decimalsCalls, ...conventionCalls];
    const phaseB =
      phaseBCalls.length > 0
        ? await client.multicall({ contracts: phaseBCalls as any, allowFailure: true })
        : [];

    const baseRateResults = phaseB.slice(0, baseRateCalls.length);
    const premiumResults = phaseB.slice(
      baseRateCalls.length,
      baseRateCalls.length + premiumCalls.length,
    );
    const decimalsResults = phaseB.slice(
      baseRateCalls.length + premiumCalls.length,
      baseRateCalls.length + premiumCalls.length + decimalsCalls.length,
    );
    const conventionResults = phaseB.slice(baseRateCalls.length + premiumCalls.length + decimalsCalls.length);

    // A failed convention read is not cached, so the next run asks again; meanwhile that market's
    // reference rate is unknown (NULL) rather than taken from the path that may not fit its oracle.
    conventionAddresses.forEach((addr, i) => {
      const res = conventionResults[i];
      if (res && res.status === "success") {
        const [, , convention] = res.result as readonly [bigint, bigint, number, bigint];
        conventionCache.set(decimalsKey(contract.network, addr), Number(convention));
      } else {
        logger(`getOracleIndexData(${addr}) failed on ${contract.network}: ${res?.error}`, "warn");
      }
    });

    // ── Phase C: cumulative reference oracles' live index ───────────────────
    const cumulativeOracles = [
      ...new Set(
        resolved
          .map((m) => m.referenceRateOracle)
          .filter((addr) => conventionCache.get(decimalsKey(contract.network, addr)) === CUMULATIVE_CONVENTION),
      ),
    ];
    let liveRates = new Map<string, number | null | undefined>();
    if (cumulativeOracles.length > 0) {
      try {
        liveRates = await liveIndexRates(client, contract.network, cumulativeOracles);
      } catch (error) {
        logger(`Live index reads failed on ${contract.network}: ${error}`, "error");
      }
    }
    // The stored reference rate: the live index's for a cumulative oracle, Views' for a spot one.
    const referenceRate = (m: ResolvedMarket): string | null => {
      const convention = conventionCache.get(decimalsKey(contract.network, m.referenceRateOracle));
      if (convention === undefined) return null;
      if (convention !== CUMULATIVE_CONVENTION) return m.refValid ? formatUnits(m.refRateWad, 18) : null;
      const rate = liveRates.get(m.referenceRateOracle.toLowerCase());
      if (rate === undefined) {
        logger(`No live index rate for ${m.marketId} on ${contract.network}`, "error");
        return null;
      }
      return rate === null ? null : rate.toFixed(18);
    };

    // Seed the decimals cache from the batch; default 18 on read failure.
    decimalsAddresses.forEach((addr, i) => {
      const res = decimalsResults[i];
      if (res && res.status === "success") {
        decimalsCache.set(decimalsKey(contract.network, addr), Number(res.result));
      } else {
        logger(
          `Failed to read decimals() on ${addr} (${contract.network}), defaulting to 18`,
          "warn",
        );
        decimalsCache.set(decimalsKey(contract.network, addr), 18);
      }
    });

    const premiumResultByResolvedIdx = new Map<number, (typeof premiumResults)[number]>();
    premiumResolvedIdx.forEach((resolvedIdx, i) =>
      premiumResultByResolvedIdx.set(resolvedIdx, premiumResults[i]),
    );

    // ── Assemble rows ────────────────────────────────────────────────────────
    const successfulResults: MarketData[] = [];
    resolved.forEach((m, idx) => {
      const baseRes = baseRateResults[idx];
      if (!baseRes || baseRes.status !== "success") {
        failedMarkets.push(`${m.marketId}: getRateByTenor() failed: ${baseRes?.error}`);
        return;
      }
      const [baseRate, baseRateValid] = baseRes.result as readonly [bigint, boolean];
      if (!baseRateValid) {
        logger(
          `Invalid base swap rate for ${m.marketId} swapTerm=${m.swapTerm} on ${contract.network}`,
          "warn",
        );
      }
      const baseDecimals = getCachedDecimals(contract.network, m.baseSwapRateOracle);
      const baseRateFormatted = baseRateValid ? formatUnits(baseRate, baseDecimals) : null;

      // Premium: a market without a premium oracle genuinely has zero premium;
      // an invalid read stores NULL (unknown). A read failure skips the market
      // (matches the old per-read throw).
      let premiumFormatted: string | null = "0";
      if (m.hasRiskPremium) {
        const premRes = premiumResultByResolvedIdx.get(idx);
        if (!premRes || premRes.status !== "success") {
          failedMarkets.push(`${m.marketId}: getRate() failed: ${premRes?.error}`);
          return;
        }
        const [premiumRate, premiumValid] = premRes.result as readonly [bigint, boolean];
        if (!premiumValid) {
          logger(`Invalid risk premium for ${m.marketId} on ${contract.network}`, "warn");
          premiumFormatted = null;
        } else {
          premiumFormatted = formatUnits(
            premiumRate,
            getCachedDecimals(contract.network, m.riskPremiumOracle),
          );
        }
      }

      const swapTokenDecimals = getCachedDecimals(contract.network, m.swapToken);
      const lpCollateralFormatted = formatUnits(m.lpCollateralRaw, swapTokenDecimals);

      // Available liquidity = capacity for new swaps. Mirrors the frontend's
      // useAvailableLiquidity: take the unlocked portion, then apply the curve.
      const availableLiquidityRaw =
        baseRateValid && m.totalLpAvailable > 0n
          ? calculateAvailableLiquidity(
              m.totalLpAvailable,
              baseRate,
              BigInt(m.swapTerm),
              m.leverageMultiplier,
            )
          : 0n;
      const availableLiquidityFormatted = formatUnits(availableLiquidityRaw, swapTokenDecimals);

      successfulResults.push({
        market_id: m.marketId,
        market_type: m.rateType === 0 ? "buy_fix" : "buy_var",
        network: contract.network,
        swap_core_address: contract.address,
        tenor: m.swapTerm,
        reference_rate: referenceRate(m),
        base_rate: baseRateFormatted,
        risk_premium_rate: premiumFormatted,
        available_liquidity: availableLiquidityFormatted,
        lp_collateral: lpCollateralFormatted,
      });
    });

    if (failedMarkets.length > 0) {
      logger(
        `Failed to fetch data for ${failedMarkets.length} markets: ${failedMarkets.join(", ")}`,
        "warn",
      );
    }

    logger(
      `Fetched ${successfulResults.length} (market, tenor) rows across ${marketIds.length} markets on ${contract.network}`,
      "info",
    );
    return successfulResults;
  } catch (error) {
    logger(`Error fetching all market data for ${contract.network}: ${error}`, "error");
    throw error;
  }
}

// Seconds per block, to find the block REFERENCE_RATE_WINDOW_SEC back. The rate divides by the two
// blocks' own timestamps, so an estimate that's off only shifts the window.
const BLOCK_SECONDS: Record<string, number> = { mainnet: 12, sepolia: 12, base: 2, arbitrum: 0.25, optimism: 2 };
const YEAR_SECONDS = 365 * 24 * 3600;

/**
 * Each address's rate over the last REFERENCE_RATE_WINDOW_SEC from the growth of its cumulative index
 * (getCumulativeIndex) between the head and a block that far back: the log of the index ratio over 365
 * days, as Views.viewCurrentReferenceRate computes a cumulative market's reference rate, but from the
 * live index rather than SwapCore's recorded snapshots. The network's RPC must serve that much recent
 * state. Keyed by lowercased address: the rate, null when a read was invalid or the index didn't grow,
 * undefined when a read failed. Throws when the block timestamps can't be read.
 */
async function liveIndexRates(
  client: PublicClientType,
  network: string,
  addresses: readonly string[],
): Promise<Map<string, number | null | undefined>> {
  const multicall3 = client.chain.contracts?.multicall3?.address;
  if (!multicall3) throw new Error(`No Multicall3 for ${network}`);
  const latest = await client.getBlockNumber();
  const back = BigInt(Math.ceil(Number(REFERENCE_RATE_WINDOW_SEC) / (BLOCK_SECONDS[network] ?? 12)));
  // Each read is the block's timestamp, then every address's index, at that one block.
  const readAt = (blockNumber: bigint) =>
    client.multicall({
      contracts: [
        { address: multicall3, abi: MULTICALL3_ABI, functionName: "getCurrentBlockTimestamp" },
        ...addresses.map((address) => ({
          address: address as `0x${string}`,
          abi: INDEX_SOURCE_ABI,
          functionName: "getCumulativeIndex",
        })),
      ] as any,
      blockNumber,
      allowFailure: true,
    });
  const [now, past] = await Promise.all([readAt(latest), readAt(latest > back ? latest - back : 0n)]);
  const [nowTs, pastTs] = [now[0], past[0]];
  if (nowTs?.status !== "success" || pastTs?.status !== "success") {
    throw new Error("block timestamp read failed");
  }
  const elapsed = Number((nowTs.result as bigint) - (pastTs.result as bigint));

  const rates = new Map<string, number | null | undefined>();
  addresses.forEach((address, i) => {
    const nowRes = now[i + 1];
    const pastRes = past[i + 1];
    if (nowRes?.status !== "success" || pastRes?.status !== "success") {
      const error = nowRes?.status === "failure" ? nowRes.error : pastRes?.error;
      logger(`getCumulativeIndex() failed on ${address} (${network}): ${error}`, "error");
      rates.set(address.toLowerCase(), undefined);
      return;
    }
    const [idxNow, nowValid] = nowRes.result as readonly [bigint, boolean];
    const [idxPast, pastValid] = pastRes.result as readonly [bigint, boolean];
    // Views' validity rules: both reads valid, nonzero, and the index grew.
    const valid = nowValid && pastValid && idxPast > 0n && idxNow > idxPast && elapsed > 0;
    if (!valid) logger(`Invalid live index rate for ${address} on ${network}`, "warn");
    rates.set(
      address.toLowerCase(),
      valid ? (Math.log1p(Number(idxNow - idxPast) / Number(idxPast)) * YEAR_SECONDS) / elapsed : null,
    );
  });
  return rates;
}

/** A history row for an index source: its floating rate alone, keyed by the source's address. */
export function indexSourceRow(network: string, address: string, referenceRate: string | null): MarketData {
  const id = address.toLowerCase();
  return {
    market_id: id,
    market_type: null,
    network,
    // Scopes the timeframe averages to this source, as a SwapCore address scopes a market's.
    swap_core_address: id,
    // No tenor: the row is the floating rate alone.
    tenor: 0,
    reference_rate: referenceRate,
    base_rate: null,
    risk_premium_rate: null,
    available_liquidity: "0",
    lp_collateral: "0",
  };
}

/** The most hours one run writes for a funding source; a longer gap is the backfill script's. */
export const MAX_FUNDING_HOURS_PER_RUN = 48;
const HOUR_MS = 3600 * 1000;
const HOURS_PER_YEAR = 8760n;

/** A WAD hourly funding fraction, annualized over 365 days, as an exact decimal string. */
export const annualizeHourlyFunding = (hourlyWad: bigint): string => formatUnits(hourlyWad * HOURS_PER_YEAR, 18);

/**
 * A funding source's settled hours after `afterHour`, one 1h row each: the hour's step in the source's
 * running total, annualized, stamped at its settlement (hour index × 1h). Only the latest
 * MAX_FUNDING_HOURS_PER_RUN, and just the latest hour when `afterHour` is undefined. Throws when a read fails.
 */
export async function fetchFundingHours(source: IndexSource, afterHour: number | undefined): Promise<MarketData[]> {
  const client = await createClient(source.network);
  const address = source.address as `0x${string}`;
  const latest = Number(
    await client.readContract({ address, abi: FUNDING_SOURCE_ABI, functionName: "latestFundingHour" }),
  );
  const first = Math.max(afterHour === undefined ? latest : afterHour + 1, latest - MAX_FUNDING_HOURS_PER_RUN + 1);
  // Zero until the source's first report.
  if (latest === 0 || first > latest) return [];

  // Each hour's rate is its step from the hour before, so the read starts one hour early.
  const hours = Array.from({ length: latest - first + 2 }, (_, i) => first - 1 + i);
  const totals = await client.multicall({
    contracts: hours.map((hour) => ({
      address,
      abi: FUNDING_SOURCE_ABI,
      functionName: "cumulativeFundingAt" as const,
      args: [BigInt(hour)] as const,
    })),
    allowFailure: false,
  });

  return hours.slice(1).flatMap((hour, i): MarketData[] => {
    const [before, beforeAvailable] = totals[i];
    const [total, available] = totals[i + 1];
    // The source's first reported hour has no hour before it to step from.
    if (!beforeAvailable || !available) return [];
    return [
      {
        ...indexSourceRow(source.network, source.address, annualizeHourlyFunding(total - before)),
        timeframe: "1h",
        timestamp: new Date(hour * HOUR_MS),
      },
    ];
  });
}

/**
 * One row per index source: its live 15-minute rate (liveIndexRates), so its history reads like a
 * SwapCore market's. An invalid read stores a NULL rate; a failed one skips the source's row.
 */
export async function fetchIndexSourceData(sources: IndexSource[]): Promise<MarketData[]> {
  const networks = [...new Set(sources.map((s) => s.network))];
  const perNetwork = await Promise.all(
    networks.map(async (network) => {
      const list = sources.filter((s) => s.network === network);
      try {
        const client = await createClient(network);
        const rates = await liveIndexRates(client, network, list.map((s) => s.address));

        return list.flatMap((s): MarketData[] => {
          const rate = rates.get(s.address.toLowerCase());
          if (rate === undefined) return [];
          return [indexSourceRow(network, s.address, rate === null ? null : rate.toFixed(18))];
        });
      } catch (error) {
        logger(`Failed to fetch index-source data on ${network}: ${error}`, "error");
        return [];
      }
    }),
  );
  return perNetwork.flat();
}

/**
 * Fetches market data from every configured SwapCore contract.
 */
export async function fetchAllSwapCoreData(contracts: SwapCoreContract[]): Promise<MarketData[]> {
  try {
    logger(`Fetching data from ${contracts.length} SwapCore contracts...`, "info");

    const allDataPromises = contracts.map((contract) =>
      fetchAllMarketData(contract).catch((error) => {
        logger(`Failed to fetch data from ${contract.network}: ${error}`, "error");
        return [];
      }),
    );

    const results = await Promise.all(allDataPromises);
    const allMarketData = results.flat();

    logger(
      `Successfully fetched data for ${allMarketData.length} (market, tenor) rows total`,
      "info",
    );
    return allMarketData;
  } catch (error) {
    logger(`Error fetching data from all SwapCore contracts: ${error}`, "error");
    throw error;
  }
}
