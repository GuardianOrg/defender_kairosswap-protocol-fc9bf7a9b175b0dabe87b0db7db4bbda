import { useEffect, useMemo, useState } from "react";
import { formatUnits } from "viem";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { INDEXER_URL } from "~~/utils/apiBase";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { useMarketPoolState, usePoolSharePrice } from "~~/utils/swapMarkets";

const YEAR_SECONDS = 31_536_000;
const DAY_SECONDS = 86_400;

// Below one day of history the annualization exponent (YEAR / elapsed) exceeds
// 365, so any intraday wiggle compounds into a meaningless figure. Gate it.
const MIN_WINDOW_SECONDS = DAY_SECONDS;

interface SnapshotPoint {
  sharePrice: bigint;
  timestamp: number;
}

export interface RealizedAPYResult {
  apy: number | null; // decimal: 0.0623 = 6.23%
  apyFormatted: string | null; // "6.23%" | "-1.40%" | null
  windowDays: number | null; // ACTUAL lookback window in days (may be < requested if data is sparse)
  isLoading: boolean;
  hasInsufficientData: boolean; // true → caller should render "N/A"
}

const sanitize = (value: string) =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/[\x00-\x1f]/g, "");

const toEventPoint = (raw: any): SnapshotPoint | null =>
  raw && raw.sharePrice != null ? { sharePrice: BigInt(raw.sharePrice), timestamp: Number(raw.timestamp) } : null;

type DailyPriceRow = { sharePrice: string | null; mintPrice: string | null; dayTimestamp: number };

/**
 * The value basis for a trailing return: the MINT price, falling back to the fair
 * price on rows predating the mint/burn split (and on legacy deployments).
 *
 * Mint is the accrued mark with NO vesting deduction. `sharePrice` (and the burn
 * price) are both vesting-deducted, so a forced exit — whose crystallized gain is
 * withheld into vestingReserve the instant it is booked and only drips back over the
 * following 30 days — makes them fall at the moment the pool GAINED. Measuring the
 * return off mint books that gain in the window it was earned in, and because mint
 * does not move as the reserve drips, the 30 days after cannot double-count it.
 */
const rowPrice = (row: DailyPriceRow): bigint | null => {
  const raw = row.mintPrice ?? row.sharePrice;
  return raw == null ? null : BigInt(raw);
};

/**
 * Market-wide anchor: pick the latest daily snapshot at or before the cutoff.
 * Daily granularity caps the window at the requested length and keeps it
 * comparable across markets.
 *
 * Two data slices feed this:
 *   - `history`  — the most recent 1000 daily snapshots (newest-first), so
 *                  every finite window (7D/30D/90D/1Y) is always covered.
 *   - `earliest` — the earliest few daily snapshots (ascending), used as the
 *                  true-launch fallback for the ALL window and for markets
 *                  younger than the requested window. Without this, a market
 *                  older than ~1000 days would anchor ~2.7 years back on ALL
 *                  instead of at true launch.
 */
const pickMarketAnchor = (data: any, cutoffTimestamp: number): SnapshotPoint | null => {
  const historyItems: DailyPriceRow[] = data?.history?.items ?? [];
  const earliestItems: DailyPriceRow[] = data?.earliest?.items ?? [];

  const points: SnapshotPoint[] = historyItems
    .map(it => ({ price: rowPrice(it), timestamp: Number(it.dayTimestamp) }))
    .filter((p): p is { price: bigint; timestamp: number } => p.price != null)
    .map(p => ({ sharePrice: p.price, timestamp: p.timestamp }))
    // Fetched newest-first (see query) — sort ascending for the scan below.
    .sort((a, b) => a.timestamp - b.timestamp);

  // Scan the recent set for the latest snapshot at-or-before the cutoff.
  let anchor: SnapshotPoint | null = null;
  for (const p of points) {
    if (p.timestamp <= cutoffTimestamp) anchor = p;
    else break;
  }
  if (anchor) return anchor;

  // Fallback: prefer the true earliest snapshot over the oldest of the recent
  // set. `earliest` is asc-limit-100 so we can skip a long startup stretch of
  // null-sharePrice rows (days with only swap-opens carry no LP price).
  for (const it of earliestItems) {
    const price = rowPrice(it);
    if (price != null) return { sharePrice: price, timestamp: Number(it.dayTimestamp) };
  }
  return points[0] ?? null;
};

/**
 * Account-scoped anchor: the LP's most recent supply/withdraw event at or
 * before the cutoff, falling back to their earliest event (entry point).
 *
 * NOTE: no caller currently passes `account` — LpPositionsTable moved to a
 * money-weighted return on capital. This path is intentionally retained for a
 * possible future per-LP realized-APY surface; remove it if that doesn't land.
 */
const pickAccountAnchor = (data: any): SnapshotPoint | null => {
  const supplyAt = toEventPoint(data?.supplyAtAnchor?.items?.[0]);
  const withdrawAt = toEventPoint(data?.withdrawAtAnchor?.items?.[0]);
  const firstSupply = toEventPoint(data?.firstSupply?.items?.[0]);
  const firstWithdraw = toEventPoint(data?.firstWithdraw?.items?.[0]);

  const anchored = [supplyAt, withdrawAt].filter((p): p is SnapshotPoint => !!p);
  if (anchored.length > 0) return anchored.reduce((a, b) => (b.timestamp > a.timestamp ? b : a));

  const earliest = [firstSupply, firstWithdraw].filter((p): p is SnapshotPoint => !!p);
  if (earliest.length > 0) return earliest.reduce((a, b) => (a.timestamp < b.timestamp ? a : b));

  return null;
};

/**
 * Annualized trailing LP return over a configurable window, derived from indexed
 * daily price history on the MINT basis (see `rowPrice`).
 *
 * This is a BACKWARD-looking measure of what the pool did, and annualizing a short
 * window raises it to a large power — a 7-day window is a 52× multiplier, so a
 * single settlement or rate mark becomes a headline rate. Product surfaces show
 * `useAllMarketSupplyApy` instead, which is the forward fee yield off the live book
 * and carries no window at all. This hook remains for the /tools/lp-share-price
 * pages, where inspecting realized share-price history IS the job.
 *
 * @param marketId    The market to query.
 * @param windowDays  Requested lookback window (e.g. 7, 30, 90). Defaults to 30.
 *                    The result's `windowDays` reports the ACTUAL window used —
 *                    it may be shorter if the market/position is younger than
 *                    the request, in which case the figure annualizes whatever
 *                    history exists (callers should label with `windowDays`).
 * @param account     Optional LP address. When set, the query is scoped to that
 *                    LP's own supply/withdraw events — so the result is the
 *                    realized APY of THAT LP's position (anchored at their
 *                    entry). When omitted, the anchor comes from the market-wide
 *                    daily price snapshots (`marketMetricsDaily`).
 *
 * Strategy:
 *   1. Pick an anchor price + timestamp (see anchor helpers above).
 *   2. If no history at all, or < 1 day elapsed → hasInsufficientData ("N/A").
 *   3. APY = (currentMintPrice / anchorMintPrice)^(YEAR / Δseconds) - 1.
 */
export const useRealizedAPY = (marketId: string | undefined, windowDays = 30, account?: string): RealizedAPYResult => {
  const { targetNetwork } = useTargetNetwork();
  const chain = indexerChainName(targetNetwork);

  // Defensive: clamp to a sane positive value. 0/negative would short-circuit the lookup.
  const requestedWindowDays = windowDays > 0 ? windowDays : 30;
  const requestedWindowSeconds = requestedWindowDays * DAY_SECONDS;

  const [anchor, setAnchor] = useState<SnapshotPoint | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [hasInsufficientData, setHasInsufficientData] = useState(false);

  // Live end of the window, on the same mint basis as the anchor. Falls back to the
  // fair midpoint only where the Views lens is not deployed.
  const { data: currentSharePriceRaw } = usePoolSharePrice(marketId ?? "");
  const { poolState } = useMarketPoolState(marketId ?? "");
  const currentSharePrice = poolState?.mintPrice ?? (currentSharePriceRaw as bigint | undefined);

  useEffect(() => {
    if (!marketId || !chain) {
      setIsLoading(false);
      return;
    }

    const cutoffTimestamp = Math.floor(Date.now() / 1000) - requestedWindowSeconds;
    const safeChain = sanitize(chain);
    const safeMarketId = sanitize(marketId);
    // Indexer stores onBehalfOf lowercased (see indexer src/swapCore.ts `addr`).
    const safeAccount = account ? sanitize(account.toLowerCase()) : null;

    let cancelled = false;

    const run = async () => {
      setIsLoading(true);
      setHasInsufficientData(false);

      // Two anchor strategies:
      //  • account set → that LP's own supply/withdraw events (per-position entry).
      //  • market-wide → the indexer's daily share-price snapshots, giving a
      //    whole-day-granular anchor that genuinely caps the window and is
      //    comparable across markets.
      const query = safeAccount
        ? (() => {
            const baseWhere = `chain: "${safeChain}", marketId: "${safeMarketId}", onBehalfOf: "${safeAccount}"`;
            const anchoredWhere = `${baseWhere}, timestamp_lte: ${cutoffTimestamp}`;
            return `{
              supplyAtAnchor: collateralSupplieds(where: { ${anchoredWhere} }, orderBy: "timestamp", orderDirection: "desc", limit: 1) {
                items { sharePrice timestamp }
              }
              withdrawAtAnchor: collateralTokenWithdrawns(where: { ${anchoredWhere} }, orderBy: "timestamp", orderDirection: "desc", limit: 1) {
                items { sharePrice timestamp }
              }
              firstSupply: collateralSupplieds(where: { ${baseWhere} }, orderBy: "timestamp", orderDirection: "asc", limit: 1) {
                items { sharePrice timestamp }
              }
              firstWithdraw: collateralTokenWithdrawns(where: { ${baseWhere} }, orderBy: "timestamp", orderDirection: "asc", limit: 1) {
                items { sharePrice timestamp }
              }
            }`;
          })()
        : // `history` newest-first so the most recent 1000 days are always
          // returned (covers every finite window). `earliest` is a small
          // ascending tail so the ALL window can anchor at true launch even on
          // markets older than 1000 days. Limit 100 on `earliest` skips past
          // any startup stretch of null-sharePrice days (days with only swap
          // opens carry no LP price); a market with >100 consecutive null days
          // at launch would degrade to the oldest recent-history point.
          `{
            history: marketMetricsDailys(where: { chain: "${safeChain}", marketId: "${safeMarketId}" }, orderBy: "dayTimestamp", orderDirection: "desc", limit: 1000) {
              items { sharePrice mintPrice dayTimestamp }
            }
            earliest: marketMetricsDailys(where: { chain: "${safeChain}", marketId: "${safeMarketId}" }, orderBy: "dayTimestamp", orderDirection: "asc", limit: 100) {
              items { sharePrice mintPrice dayTimestamp }
            }
          }`;

      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 15_000);
        const res = await fetch(INDEXER_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query }),
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        const json = await res.json();
        if (cancelled) return;
        if (json.errors) throw new Error(json.errors[0].message);

        const chosen = safeAccount ? pickAccountAnchor(json.data) : pickMarketAnchor(json.data, cutoffTimestamp);

        if (!chosen) {
          setHasInsufficientData(true);
          setAnchor(null);
        } else {
          setAnchor(chosen);
        }
        setIsLoading(false);
      } catch (e) {
        if (cancelled) return;
        console.error("useRealizedAPY failed", e);
        setHasInsufficientData(true);
        setIsLoading(false);
      }
    };

    run();
    return () => {
      cancelled = true;
    };
  }, [marketId, chain, requestedWindowSeconds, account]);

  return useMemo<RealizedAPYResult>(() => {
    if (isLoading) {
      return { apy: null, apyFormatted: null, windowDays: null, isLoading: true, hasInsufficientData: false };
    }
    if (hasInsufficientData || !anchor || currentSharePrice === undefined) {
      return { apy: null, apyFormatted: null, windowDays: null, isLoading: false, hasInsufficientData: true };
    }

    const elapsedSec = Math.floor(Date.now() / 1000) - anchor.timestamp;
    // Gate: zero/negative window, zero anchor, or < 1 day of history → "N/A".
    if (elapsedSec < MIN_WINDOW_SECONDS || anchor.sharePrice === 0n) {
      return { apy: null, apyFormatted: null, windowDays: null, isLoading: false, hasInsufficientData: true };
    }

    const ratio = Number(formatUnits(currentSharePrice, 18)) / Number(formatUnits(anchor.sharePrice, 18));
    if (!Number.isFinite(ratio) || ratio <= 0) {
      return { apy: null, apyFormatted: null, windowDays: null, isLoading: false, hasInsufficientData: true };
    }

    const apy = Math.pow(ratio, YEAR_SECONDS / elapsedSec) - 1;
    const actualWindowDays = elapsedSec / DAY_SECONDS;
    const apyFormatted = `${(apy * 100).toFixed(2)}%`;

    return { apy, apyFormatted, windowDays: actualWindowDays, isLoading: false, hasInsufficientData: false };
  }, [isLoading, hasInsufficientData, anchor, currentSharePrice]);
};
