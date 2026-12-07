import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useTokenSymbolCache } from "~~/components/TokenSymbolProvider";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useOracleDescription } from "~~/hooks/scaffold-eth/useOracleDescription";
import { useMarketHref } from "~~/hooks/useChainUrl";
import { supplyApyFrom, useAllMarketSupplyApy, useRecentSwapCounts } from "~~/hooks/useIndexer";
import { usePoolUtilization } from "~~/hooks/usePoolUtilization";
import { marketClickAttrs, marketLabel } from "~~/utils/analytics";
import MARKET_IMAGES from "~~/utils/marketImgs";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { MarketData, useBaseSwapRate, useCurrentReferenceRate, useRiskPremium } from "~~/utils/swapMarkets";

type ViewMode = "buy" | "supply";
type MarketSide = "FIXED" | "FLOATING";

interface HeroMarketCardData {
  marketId: string;
  side: MarketSide;
  oracleDescription: string | null;
  imagePath: string | null;
  // Buy view
  baseRateFormatted: string | null;
  referenceRateFormatted: string | null;
  // Supply view
  utilizationFormatted: string | null;
  apyValue: number | null;
  apyFormatted: string | null;
}

/* ── Count-up animation for rate values ── */
function CountUp({ value, duration = 800 }: { value: string; duration?: number }) {
  const [display, setDisplay] = useState(value);
  const prevTarget = useRef<number | null>(null);
  const rafId = useRef<number>(0);

  useEffect(() => {
    const match = value.match(/^([\d.]+)(.*)$/);
    if (!match) {
      setDisplay(value);
      return;
    }
    const target = parseFloat(match[1]);
    const suffix = match[2];
    const start = prevTarget.current ?? 0;
    prevTarget.current = target;
    const startTime = performance.now();

    const tick = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(elapsed / duration, 1);
      const eased = 1 - Math.pow(1 - progress, 3);
      const current = start + (target - start) * eased;
      setDisplay(`${current.toFixed(2)}${suffix}`);
      if (progress < 1) {
        rafId.current = requestAnimationFrame(tick);
      }
    };
    rafId.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId.current);
  }, [value, duration]);

  return <>{display}</>;
}

/* ── Per-market invisible data fetcher ── */
function MarketProbe({
  market,
  marketId,
  incomeByMarket,
  onData,
}: {
  market: MarketData;
  marketId: string;
  /** Chain-wide annualized fee income, fetched once by the parent. */
  incomeByMarket: Map<string, bigint>;
  onData: (marketId: string, data: HeroMarketCardData) => void;
}) {
  const { targetNetwork } = useTargetNetwork();
  const { oracleDescription } = useOracleDescription(market.referenceRateOracle);
  const { referenceRateWad } = useCurrentReferenceRate(marketId);
  // baseRate convention matches OrderWidget — read from corresponding market's oracle.
  const { baseRate: baseRateRaw } = useBaseSwapRate(market.correspondingMarketId);
  const baseRateWad = baseRateRaw as unknown as bigint | undefined;
  const { riskPremiumWad } = useRiskPremium(market.riskPremiumOracle, targetNetwork?.id ?? 31337);
  const { utilizationFormatted, totalCollateral } = usePoolUtilization(marketId);
  // Spot fee yield: the chain-wide numerator over this pool's own live collateral,
  // which usePoolUtilization is already reading a line above.
  const { apy: apyValue, apyFormatted } = supplyApyFrom(
    incomeByMarket.get(marketId.toLowerCase()) ?? null,
    totalCollateral,
  );

  useEffect(() => {
    const firstWord = oracleDescription?.split(" ")[0]?.toLowerCase();
    const imagePath = firstWord ? MARKET_IMAGES[firstWord] || null : null;

    const formatPct = (wad: bigint) =>
      new Intl.NumberFormat("en-US", {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      }).format(Number(wad) / 1e18);

    // riskPremium always rides the FIXED leg: added when the buyer pays it (FIXED), subtracted
    // when they receive it (FLOATING). The contract attaches it to the leg the buyer pays, but
    // both legs share notional and term so the net is identical — and this leaves the variable
    // leg as the bare underlying rate. It is part of the executable quote either way, so a
    // missing read is missing data: suppress the fixed leg rather than quoting it premium-free.
    const side: MarketSide = market.rateType === 0 ? "FIXED" : "FLOATING";
    const rpMissing = riskPremiumWad === undefined || riskPremiumWad === null;
    const rp = riskPremiumWad ?? 0n;

    // Only suppress on missing data (null/undefined). A genuine 0% rate or a
    // brief negative-rate excursion (rates are signed int256 in the contract)
    // is real and should render, not be hidden as "--".
    const baseRateFormatted =
      baseRateWad !== undefined && baseRateWad !== null && !rpMissing
        ? formatPct(baseRateWad + (side === "FIXED" ? rp : -rp))
        : null;
    const referenceRateFormatted =
      referenceRateWad !== undefined && referenceRateWad !== null ? formatPct(referenceRateWad) : null;

    onData(marketId, {
      marketId,
      side,
      oracleDescription: oracleDescription || null,
      imagePath,
      baseRateFormatted,
      referenceRateFormatted,
      utilizationFormatted: utilizationFormatted ?? null,
      apyValue,
      apyFormatted,
    });
  }, [
    oracleDescription,
    referenceRateWad,
    baseRateWad,
    riskPremiumWad,
    utilizationFormatted,
    apyValue,
    apyFormatted,
    marketId,
    market.rateType,
    onData,
  ]);

  return null;
}

/* ── Skeleton placeholder card ── */
function SkeletonCard({ index }: { index: number }) {
  return (
    <div className="kh-rate-card" style={{ animationDelay: `${0.6 + index * 0.15}s` }}>
      <div className="kh-rate-card__shimmer" />
      <div className="kh-rate-card__inner">
        <div className="kh-rate-card__header">
          <div className="kh-rate-card__asset">
            <div className="kh-rate-card__icon kh-rate-card__icon--placeholder">...</div>
            <span className="kh-rate-card__name">Loading...</span>
          </div>
        </div>
        <div className="kh-rate-card__grid">
          <div>
            <div className="kh-rate-card__label">--</div>
            <div className="kh-rate-card__value">--</div>
          </div>
          <div>
            <div className="kh-rate-card__label">--</div>
            <div className="kh-rate-card__value">--</div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── Card — variant depends on view ── */
function HeroRateCard({
  data,
  view,
  swapCount24h,
  visible,
  clickAttrs,
}: {
  data: HeroMarketCardData;
  view: ViewMode;
  swapCount24h: number;
  visible: boolean;
  /** Market Clicked data attributes (marketClickAttrs). */
  clickAttrs: ReturnType<typeof marketClickAttrs>;
}) {
  const marketUrl = useMarketHref();
  const href = view === "supply" ? marketUrl(data.marketId, "earn") : marketUrl(data.marketId);
  const badgePositive = view === "supply" ? data.apyValue !== null : swapCount24h > 0;

  return (
    <Link
      href={href}
      className={`kh-rate-card kh-rate-card--reveal ${visible ? "kh-rate-card--visible" : ""}`}
      {...clickAttrs}
    >
      <div className="kh-rate-card__shimmer" />
      <div className="kh-rate-card__inner">
        <div className="kh-rate-card__header">
          <div className="kh-rate-card__asset">
            {data.imagePath ? (
              <Image
                src={data.imagePath}
                alt=""
                width={28}
                height={28}
                className="kh-rate-card__market-icon"
                onError={e => {
                  e.currentTarget.style.display = "none";
                }}
              />
            ) : (
              <div className="kh-rate-card__icon kh-rate-card__icon--placeholder">⬡</div>
            )}
            <span className="kh-rate-card__name">{data.oracleDescription}</span>
            {/* Named LONG/SHORT here, as MarketDirectionSelector names the pair, rather than by
                the FIXED/FLOATING rateType the badge carries internally. Supply view only — the buy
                view's rate rows below name the LEGS ("Pay Fixed Rate"), which is a different thing
                and has to keep saying fixed and floating. */}
            {view === "supply" && <span className="kh-side-badge">{data.side === "FIXED" ? "LONG" : "SHORT"}</span>}
          </div>
          {view === "supply" && data.apyFormatted && (
            <div className={`kh-badge kh-badge--${badgePositive ? "up" : "down"}`}>
              APY: <CountUp value={data.apyFormatted} />
            </div>
          )}
          {view === "buy" && swapCount24h > 0 && (
            <div className={`kh-badge kh-badge--${badgePositive ? "up" : "down"}`}>
              {`${swapCount24h} swap${swapCount24h === 1 ? "" : "s"} · 24h`}
            </div>
          )}
        </div>
        <div className="kh-rate-card__grid">
          {view === "supply" ? (
            <>
              <div>
                <div className="kh-rate-card__label">Utilization</div>
                <div className="kh-rate-card__value">{data.utilizationFormatted ?? "--"}</div>
              </div>
              <div>
                {/* Matches the badge above — two labels for the same figure on one card must not
                    disagree about what it is called. */}
                <div className="kh-rate-card__label">APY</div>
                <div className="kh-rate-card__value kh-rate-card__value--accent">
                  {data.apyFormatted ? <CountUp value={data.apyFormatted} /> : "--"}
                </div>
              </div>
            </>
          ) : (
            (() => {
              // The rate the buyer PAYS always renders first.
              const fixedLeg = (
                <div key="fixed">
                  <div className="kh-rate-card__label">
                    {data.side === "FIXED" ? "Pay Fixed Rate" : "Receive Fixed Rate"}
                  </div>
                  <div className="kh-rate-card__value">
                    {data.baseRateFormatted ? <CountUp value={data.baseRateFormatted} /> : "--"}
                  </div>
                </div>
              );
              const floatingLeg = (
                <div key="floating">
                  <div className="kh-rate-card__label">
                    {data.side === "FLOATING" ? "Pay Floating Rate" : "Receive Floating Rate"}
                  </div>
                  <div className="kh-rate-card__value">
                    {data.referenceRateFormatted ? (
                      <>
                        <CountUp value={data.referenceRateFormatted} />
                        <sup className="text-warning">*</sup>
                      </>
                    ) : (
                      "--"
                    )}
                  </div>
                </div>
              );
              return data.side === "FIXED" ? (
                <>
                  {fixedLeg}
                  {floatingLeg}
                </>
              ) : (
                <>
                  {floatingLeg}
                  {fixedLeg}
                </>
              );
            })()
          )}
        </div>
      </div>
    </Link>
  );
}

/* ── Main component ── */
// view is set by the hosting hero: "buy" ranks by 24h swap count (Hot Markets),
// "supply" ranks by spot supply APY — the rate today's book pays (Top Yields).
export default function HeroLiveMarkets({
  markets,
  marketIds,
  view = "buy",
  ready = false,
}: {
  markets?: MarketData[];
  marketIds?: string[];
  view?: ViewMode;
  /** Market list has settled — an empty list is then "no markets", not "still loading". */
  ready?: boolean;
}) {
  const { targetNetwork } = useTargetNetwork();
  // Swap token symbols for the Market Clicked label, read from the shared cache, which the host page
  // (app/market/home) fills for these same markets with useSwapTokenSymbols (no extra RPC reads here). A symbol
  // not cached yet labels as "?".
  const tokenSymbols = useTokenSymbolCache();

  // Pair markets[] with marketIds[] index-wise.
  const marketEntries = useMemo(() => {
    if (!markets || !marketIds) return [];
    const pairs: { market: MarketData; marketId: string }[] = [];
    for (let i = 0; i < markets.length && i < marketIds.length; i++) {
      pairs.push({ market: markets[i], marketId: marketIds[i] });
    }
    return pairs;
  }, [markets, marketIds]);

  // 24h swap counts (Buy view ranking). Fetched once for all markets on the chain, but
  // only looked up for the `marketIds` props (already allowlist-filtered by the page),
  // so an off-list market can never rank or appear here.
  const chainName = indexerChainName(targetNetwork);
  const { counts: swapCounts24h } = useRecentSwapCounts(chainName, 86_400);
  // Supply-view ranking + card figure. One chain-wide fetch, looked up per probe, on the
  // same pattern as the swap counts above.
  const { incomeByMarket, isLoading: apyLoading } = useAllMarketSupplyApy(chainName);

  const [marketDataMap, setMarketDataMap] = useState<Record<string, HeroMarketCardData>>({});
  const handleData = useCallback((marketId: string, data: HeroMarketCardData) => {
    setMarketDataMap(prev => {
      const existing = prev[marketId];
      if (
        existing &&
        existing.oracleDescription === data.oracleDescription &&
        existing.baseRateFormatted === data.baseRateFormatted &&
        existing.referenceRateFormatted === data.referenceRateFormatted &&
        existing.utilizationFormatted === data.utilizationFormatted &&
        existing.apyValue === data.apyValue
      ) {
        return prev;
      }
      return { ...prev, [marketId]: data };
    });
  }, []);

  // Rank markets per view. No oracle dedup — both sides of a pair can appear if both are hot.
  const topMarkets = useMemo(() => {
    const ranked = marketEntries
      .map(({ market, marketId }) => {
        const data = marketDataMap[marketId];
        const count = swapCounts24h.get(marketId.toLowerCase()) ?? 0;
        return { market, marketId, data, count };
      })
      .filter(m => !!m.data);

    if (view === "supply") {
      // A pool with no live swaps has no yield to rank and must not hold a "Top Yields"
      // slot showing a dash — drop it from the running rather than sorting it last.
      return ranked
        .filter(m => m.data!.apyValue !== null)
        .sort((a, b) => b.data!.apyValue! - a.data!.apyValue!)
        .slice(0, 3);
    } else {
      ranked.sort((a, b) => b.count - a.count);
    }

    return ranked.slice(0, 3);
  }, [marketEntries, marketDataMap, swapCounts24h, view]);

  // Reveal once we have a probed datum for each of the top markets. In the supply view the
  // RANKING itself waits on the chain-wide APY fetch, so revealing before it lands would show
  // cards that then visibly reorder under the reader.
  const allLoaded =
    topMarkets.length >= 1 && topMarkets.every(m => !!m.data?.oracleDescription) && !(view === "supply" && apyLoading);
  const [revealedCount, setRevealedCount] = useState(0);
  const totalCards = topMarkets.length;

  useEffect(() => {
    if (!allLoaded) {
      setRevealedCount(0);
      return;
    }
    let count = 0;
    const interval = setInterval(() => {
      count++;
      setRevealedCount(count);
      if (count >= totalCards) clearInterval(interval);
    }, 500);
    return () => clearInterval(interval);
  }, [allLoaded, totalCards, view]);

  return (
    <>
      {/* Invisible data probes — one per market, always rendered so hooks fire */}
      {marketEntries.map(({ market, marketId }) => (
        <MarketProbe
          key={marketId}
          market={market}
          marketId={marketId}
          incomeByMarket={incomeByMarket}
          onData={handleData}
        />
      ))}
      <div className="kh-markets">
        <div
          className="kh-markets__label kh-anim-up flex items-center justify-between"
          style={{ animationDelay: "0.5s" }}
        >
          <span>{view === "supply" ? "Top Yields" : "Hot Markets"}</span>
        </div>

        {ready && marketEntries.length === 0 ? (
          // Settled with nothing to rank (e.g. the allowlist leaves no markets on this
          // chain): a quiet note, not skeletons that shimmer forever.
          <p className="kh-markets__empty kh-anim-up" style={{ animationDelay: "0.6s" }}>
            No markets available on this network.
          </p>
        ) : view === "supply" && !apyLoading && topMarkets.length === 0 ? (
          // Markets exist but every pool is idle, so the yield filter emptied the ranking.
          // Without this branch allLoaded can never go true and the skeletons shimmer forever.
          <p className="kh-markets__empty kh-anim-up" style={{ animationDelay: "0.6s" }}>
            No pools are earning yet — no live swaps on this network.
          </p>
        ) : !allLoaded ? (
          [0, 1, 2].map(i => <SkeletonCard key={i} index={i} />)
        ) : (
          topMarkets.map((m, i) => (
            <HeroRateCard
              key={m.marketId}
              data={m.data!}
              view={view}
              swapCount24h={m.count}
              visible={i < revealedCount}
              clickAttrs={marketClickAttrs(
                marketLabel(
                  tokenSymbols?.getSymbol(`${targetNetwork.id}:${m.market.swapToken.toLowerCase()}`),
                  m.market.swapTerm,
                  m.market.rateType,
                ),
                "hero_rail",
                i + 1,
              )}
            />
          ))
        )}

        <Link href="#markets" className="kh-swap-cta kh-anim-card" style={{ animationDelay: "1.1s" }}>
          <div className="kh-swap-cta__left">
            <div className="kh-swap-cta__icon">⇄</div>
            <div>
              <div className="kh-swap-cta__title">View All Markets</div>
              <div className="kh-swap-cta__sub">
                {view === "supply" ? "Browse all markets to supply liquidity" : "Browse all available rate swaps"}
              </div>
            </div>
          </div>
          <span className="kh-swap-cta__link">Explore →</span>
        </Link>
      </div>
    </>
  );
}
