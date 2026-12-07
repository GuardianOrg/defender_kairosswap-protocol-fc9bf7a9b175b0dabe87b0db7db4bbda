/**
 * Which Kairos markets can fix an Aave V3 loan, and where the router lives.
 *
 * A market qualifies when it is a live, allowlisted BUY_FIXED market (useFixRateMarketGroups) whose reference
 * oracle is one of this chain's `CumulativeIndexBorrowAave_*` deployments AND whose swap token is that oracle's
 * Aave reserve (`asset()`) — i.e. its floating leg is exactly the index the Aave loan accrues on. Once the router
 * is deployed it must also be the oracle the router pins for that asset (`referenceOracleOf`), since the router
 * rejects anything else on-chain.
 */
import { useMemo } from "react";
import { FIXED_RATE_LOAN_ROUTER_ABI } from "../aave/abis";
import { getFixedRateLoanRouter } from "./router";
import type { Address } from "viem";
import { parseAbi } from "viem";
import { useReadContracts } from "wagmi";
import deployedContracts from "~~/contracts/deployedContracts";
import { FixRateMarketGroup, FixRateMarketOption, useAssetSymbols, useFixRateMarketGroups } from "~~/utils/fixRate";

/** Loan terms below this are not offered (the 1d markets are rate-signal markets, not loan products). */
export const MIN_LOAN_TERM_SECONDS = 7 * 24 * 60 * 60;

const AAVE_INDEX_NAME = /^CumulativeIndexBorrowAave_[a-z0-9_]+_borrow$/;
const INDEX_ORACLE_ABI = parseAbi(["function asset() view returns (address)"]);

export { getFixedRateLoanRouter };

/** This chain's live Aave borrow-index oracles (legacy records excluded by the name pattern). */
const aaveBorrowIndexOracles = (chainId: number): Address[] => {
  const contracts = (deployedContracts as any)[chainId] ?? {};
  return Object.entries(contracts)
    .filter(([name]) => AAVE_INDEX_NAME.test(name))
    .map(([, c]) => (c as { address: Address }).address);
};

/** An Aave reserve with a Kairos borrow-index oracle on this chain (whether or not a market is offered now). */
export interface BorrowIndex {
  borrowAsset: Address;
  referenceOracle: Address;
  symbol?: string;
}

export interface LoanMarket {
  /** The Aave reserve borrowed (== the markets' swap token). */
  borrowAsset: Address;
  symbol: string;
  referenceOracle: Address;
  group: FixRateMarketGroup;
  /** Loan-length terms, shortest first. */
  options: FixRateMarketOption[];
}

export const useLoanMarkets = (chainId: number) => {
  const { groups, isLoading: groupsLoading } = useFixRateMarketGroups();
  const router = getFixedRateLoanRouter(chainId);
  const oracles = useMemo(() => aaveBorrowIndexOracles(chainId), [chainId]);

  const { data: assets, isLoading: assetsLoading } = useReadContracts({
    contracts: oracles.map(address => ({ address, abi: INDEX_ORACLE_ABI, functionName: "asset", chainId }) as const),
    allowFailure: true,
    query: { enabled: oracles.length > 0, staleTime: Infinity },
  });

  const assetByOracle = useMemo(() => {
    const m = new Map<string, Address>();
    oracles.forEach((o, i) => {
      const r = assets?.[i];
      if (r?.status === "success") m.set(o.toLowerCase(), r.result as Address);
    });
    return m;
  }, [oracles, assets]);

  const { data: pinned, isLoading: pinnedLoading } = useReadContracts({
    contracts: router
      ? Array.from(assetByOracle.values()).map(
          asset =>
            ({
              address: router,
              abi: FIXED_RATE_LOAN_ROUTER_ABI,
              functionName: "referenceOracleOf",
              args: [asset],
              chainId,
            }) as const,
        )
      : [],
    allowFailure: true,
    query: { enabled: !!router && assetByOracle.size > 0, staleTime: Infinity },
  });

  const candidates = useMemo(() => {
    const pinnedByAsset = new Map<string, string>();
    if (router) {
      Array.from(assetByOracle.values()).forEach((asset, i) => {
        const r = pinned?.[i];
        if (r?.status === "success") pinnedByAsset.set(asset.toLowerCase(), String(r.result).toLowerCase());
      });
    }
    return groups
      .filter(g => {
        const oracle = g.referenceRateOracle.toLowerCase();
        const asset = assetByOracle.get(oracle);
        if (!asset || asset.toLowerCase() !== g.swapToken.toLowerCase()) return false;
        return !router || pinnedByAsset.get(asset.toLowerCase()) === oracle;
      })
      .map(g => ({
        group: g,
        options: g.options.filter(o => o.swapTermSeconds >= MIN_LOAN_TERM_SECONDS),
      }))
      .filter(c => c.options.length > 0);
  }, [groups, assetByOracle, pinned, router]);

  // Every Aave borrow index this chain has an oracle for — offered or not. The portfolio pairs against these so a
  // loan and its hedges stay visible after the last market for its asset is retired.
  const borrowIndexes = useMemo<BorrowIndex[]>(
    () =>
      Array.from(assetByOracle.entries()).map(([oracle, asset]) => ({
        borrowAsset: asset,
        referenceOracle: oracle as Address,
      })),
    [assetByOracle],
  );

  const symbols = useAssetSymbols(
    borrowIndexes.map(b => b.borrowAsset),
    chainId,
  );

  const labeledIndexes = useMemo<BorrowIndex[]>(
    () => borrowIndexes.map(b => ({ ...b, symbol: symbols[b.borrowAsset.toLowerCase()] || "" })),
    [borrowIndexes, symbols],
  );

  const markets = useMemo<LoanMarket[]>(
    () =>
      candidates.map(c => ({
        borrowAsset: c.group.swapToken as Address,
        symbol: symbols[c.group.swapToken.toLowerCase()] || "",
        referenceOracle: c.group.referenceRateOracle as Address,
        group: c.group,
        options: c.options,
      })),
    [candidates, symbols],
  );

  return {
    markets,
    borrowIndexes: labeledIndexes,
    router,
    isLoading: groupsLoading || assetsLoading || (!!router && pinnedLoading),
  };
};
