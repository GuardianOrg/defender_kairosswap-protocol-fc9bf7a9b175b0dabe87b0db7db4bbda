import React, { useCallback, useEffect, useMemo, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useTokenSymbolCache } from "~~/components/TokenSymbolProvider";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useOracleDescription } from "~~/hooks/scaffold-eth/useOracleDescription";
import { useMarketHref } from "~~/hooks/useChainUrl";
import { supplyApyFrom, useAllMarketSupplyApy } from "~~/hooks/useIndexer";
import { usePoolUtilization } from "~~/hooks/usePoolUtilization";
import { marketClickAttrs, marketLabel } from "~~/utils/analytics";
import { MarketPair, buildMarketPairs } from "~~/utils/buildMarketPairs";
import MARKET_IMAGES from "~~/utils/marketImgs";
import { indexerChainName } from "~~/utils/scaffold-eth";
import { MarketData, useAllInFixedRate, useAvailableLiquidity, useCurrentReferenceRate } from "~~/utils/swapMarkets";

type TickerVariant = "buy" | "earn";

interface TickerItemData {
  href: string;
  imagePath: string | null;
  label: string | null;
  value: string | null;
  up: boolean;
}

const marketImageFor = (oracleDescription: string | null | undefined): string | null => {
  const firstWord = oracleDescription?.split(" ")[0]?.toLowerCase();
  return firstWord ? MARKET_IMAGES[firstWord] || null : null;
};

/* Buy view: one item per market pair, headlining the BUY_FIXED all-in rate. */
function BuyTickerProbe({ pair, onData }: { pair: MarketPair; onData: (key: string, data: TickerItemData) => void }) {
  const marketUrl = useMarketHref();
  const { oracleDescription } = useOracleDescription(pair.longRateMarket.referenceRateOracle);

  const { referenceRateWad } = useCurrentReferenceRate(pair.longRateMarketId);

  // Headline the BUY_FIXED side only: all-in fixed rate = baseRate + utilFee + riskPremium.
  // Util fee is sampled at 2% of available liquidity so the number matches MarketsTable.
  const { availableLiquidity } = useAvailableLiquidity(
    pair.longRateMarketId,
    referenceRateWad,
    pair.longRateMarket.swapTerm,
    pair.longRateMarket.leverageMultiplier,
  );
  const sampleSize = availableLiquidity ? (availableLiquidity * 2n) / 100n : 0n;
  const { allInFormatted } = useAllInFixedRate(pair.longRateMarket, pair.shortRateMarketId, sampleSize);

  const key = `${pair.longRateMarketId}-${pair.shortRateMarketId}`;

  useEffect(() => {
    onData(key, {
      href: marketUrl(pair.longRateMarketId),
      imagePath: marketImageFor(oracleDescription),
      label: oracleDescription ? `${oracleDescription} Fixed Rate` : null,
      value: allInFormatted,
      up: true,
    });
  }, [oracleDescription, allInFormatted, key, pair.longRateMarketId, onData, marketUrl]);

  return null;
}

/* Earn view: one item per market (both sides of a pair are supply-able), headlining
   the realized LP APY and deep-linking into the market's Earn view. */
function EarnTickerProbe({
  market,
  marketId,
  incomeByMarket,
  onData,
}: {
  market: MarketData;
  marketId: string;
  /** Chain-wide annualized fee income, fetched once by the parent. */
  incomeByMarket: Map<string, bigint>;
  onData: (key: string, data: TickerItemData) => void;
}) {
  const marketUrl = useMarketHref();
  const { oracleDescription } = useOracleDescription(market.referenceRateOracle);
  // Spot fee yield — no window, so the label names no window either.
  const { totalCollateral } = usePoolUtilization(marketId);
  const { apy, apyFormatted } = supplyApyFrom(incomeByMarket.get(marketId.toLowerCase()) ?? null, totalCollateral);

  useEffect(() => {
    // LONG/SHORT, matching how MarketDirectionSelector names the pair everywhere else: rateType 0
    // is the long-rates market. Naming the MARKET, not the supplier's exposure — an LP in the long
    // pool is the buyer's counterparty and is therefore short rates. Consistent market identity is
    // the point; the Earn page is where a supplier's own side gets explained.
    const side = market.rateType === 0 ? "Long" : "Short";
    onData(marketId, {
      href: marketUrl(marketId, "earn"),
      imagePath: marketImageFor(oracleDescription),
      label: oracleDescription ? `${oracleDescription} · ${side} Pool APY` : null,
      // Fee yield is never negative, so the up/down tone tracks whether there IS a rate.
      value: apyFormatted ?? "—",
      up: apy !== null,
    });
  }, [oracleDescription, apy, apyFormatted, marketId, market.rateType, onData, marketUrl]);

  return null;
}

export default function HeroTicker({
  markets,
  marketIds,
  variant = "buy",
  ready = false,
}: {
  markets?: MarketData[];
  marketIds?: string[];
  variant?: TickerVariant;
  /** Market list has settled — an empty list is then "no markets", not "still loading". */
  ready?: boolean;
}) {
  const pairs = useMemo(
    () => (variant === "buy" && markets && marketIds ? buildMarketPairs(markets, marketIds) : []),
    [variant, markets, marketIds],
  );

  // Earn view rolls through every market individually (each pool is supply-able).
  const earnEntries = useMemo(() => {
    if (variant !== "earn" || !markets || !marketIds) return [];
    const entries: { market: MarketData; marketId: string }[] = [];
    for (let i = 0; i < markets.length && i < marketIds.length; i++) {
      if (markets[i] && marketIds[i]) entries.push({ market: markets[i], marketId: marketIds[i] });
    }
    return entries;
  }, [variant, markets, marketIds]);

  // Earn-view yields: one chain-wide fetch, looked up per probe.
  const { targetNetwork } = useTargetNetwork();
  const { incomeByMarket } = useAllMarketSupplyApy(variant === "earn" ? indexerChainName(targetNetwork) : undefined);

  const [tickerData, setTickerData] = useState<Record<string, TickerItemData>>({});

  const handleData = useCallback((key: string, data: TickerItemData) => {
    setTickerData(prev => {
      const existing = prev[key];
      if (
        existing &&
        existing.label === data.label &&
        existing.value === data.value &&
        existing.up === data.up &&
        existing.href === data.href
      ) {
        return prev;
      }
      return { ...prev, [key]: data };
    });
  }, []);

  const itemKeys = useMemo(
    () =>
      variant === "earn"
        ? earnEntries.map(e => e.marketId)
        : pairs.map(p => `${p.longRateMarketId}-${p.shortRateMarketId}`),
    [variant, earnEntries, pairs],
  );

  // Market Clicked label per item, index-aligned with itemKeys: the market each item links to (a buy item opens its
  // pair's BUY_FIXED market). Symbols come from the shared cache, which the host page (app/market/home) fills for
  // these same markets with useSwapTokenSymbols, so no extra RPC reads; one not cached yet labels as "?".
  const tokenSymbols = useTokenSymbolCache();
  const itemLabels = useMemo(
    () =>
      (variant === "earn" ? earnEntries.map(e => e.market) : pairs.map(p => p.longRateMarket)).map(m =>
        marketLabel(
          tokenSymbols?.getSymbol(`${targetNetwork.id}:${m.swapToken.toLowerCase()}`),
          m.swapTerm,
          m.rateType,
        ),
      ),
    [variant, earnEntries, pairs, tokenSymbols, targetNetwork.id],
  );

  if (!itemKeys.length) {
    // Once the page reports the list settled, an empty list is a real state (e.g. the
    // allowlist leaves nothing on this chain) — say so instead of a loader that never ends.
    return (
      <div className="kh-ticker kh-anim-up" style={{ animationDelay: "0.15s" }}>
        <div className="kh-ticker__track">
          <div className="kh-ticker__set">
            <div className="kh-ticker__item">
              <span className="kh-ticker__pair">
                {ready ? "No markets available on this network" : "Loading markets..."}
              </span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <>
      {variant === "earn"
        ? earnEntries.map(({ market, marketId }) => (
            <EarnTickerProbe
              key={marketId}
              market={market}
              marketId={marketId}
              incomeByMarket={incomeByMarket}
              onData={handleData}
            />
          ))
        : pairs.map(pair => (
            <BuyTickerProbe
              key={`${pair.longRateMarketId}-${pair.shortRateMarketId}`}
              pair={pair}
              onData={handleData}
            />
          ))}
      <div className="kh-ticker kh-anim-up" style={{ animationDelay: "0.15s" }}>
        <div className="kh-ticker__track">
          {[0, 1].map(rep => (
            <div key={rep} className="kh-ticker__set">
              {itemKeys.map((key, i) => {
                const data = tickerData[key];
                return (
                  <Link
                    key={key}
                    href={data?.href || "#"}
                    prefetch={false}
                    className="kh-ticker__item"
                    // Only once the item links to its market; the ticker repeats, so no position.
                    {...(data?.href ? marketClickAttrs(itemLabels[i], "hero_ticker") : undefined)}
                  >
                    {data?.imagePath && (
                      <Image
                        src={data.imagePath}
                        alt=""
                        width={16}
                        height={16}
                        className="kh-ticker__icon"
                        onError={e => {
                          e.currentTarget.style.display = "none";
                        }}
                      />
                    )}
                    <span className="kh-ticker__pair">{data?.label || "Loading..."}</span>
                    <span className={`kh-ticker__rate kh-ticker__rate--${data?.up === false ? "down" : "up"}`}>
                      {data?.value || "--"}
                    </span>
                  </Link>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
