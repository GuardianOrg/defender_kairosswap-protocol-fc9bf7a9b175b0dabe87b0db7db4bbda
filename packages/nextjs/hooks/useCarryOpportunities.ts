import { useEffect, useMemo, useState } from "react";
import { mainnet } from "wagmi/chains";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useCarryYields } from "~~/hooks/useCarryYields";
import { marketLabel } from "~~/utils/analytics";
import { effectiveCarryPct } from "~~/utils/carryTrades";
import { isLendingVenueRate, useAssetSymbols, useFixRateMarketGroups, useFixRateQuote } from "~~/utils/fixRate";
import { MIN_LOAN_TERM_SECONDS } from "~~/utils/fixedRateLoan/markets";
import { termDaysOf } from "~~/utils/fixedRateLoan/termPreference";
import { useTokenDecimals } from "~~/utils/swapMarkets";

const DEFAULT_NOTIONAL = "10000";
const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;
// A quote that hasn't resolved after this long is treated as unavailable (e.g. a base-rate read that
// stays invalid) instead of spinning forever.
export const QUOTE_STALL_MS = 20_000;
// Funding leg must be a dollar: the yield legs below are all USD-denominated.
const USD_SYMBOL = /usd/i;
// Funding asset the page opens on; falls back to the first USD group when it has no live market.
const DEFAULT_SYMBOL = /^usdt$/i;
// Carry is a production surface: Ethereum mainnet only. Base markets are test markets (kUSD etc.)
// on keeper-fed oracles. On-chain yield legs are Ethereum-only too (utils/carryTrades); the basis
// cards are the one exception — they trade on Hyperliquid.
export const CARRY_CHAIN_ID = mainnet.id;
// The borrow leg opens on Borrow Fixed (/borrow), which offers loan terms of a week or more only, so shorter
// markets are left out here too.
export const isLoanTerm = (o: { swapTermSeconds: number }) => o.swapTermSeconds >= MIN_LOAN_TERM_SECONDS;

export const wadToPct = (wad: bigint | undefined) => (wad === undefined ? undefined : Number(wad) / 1e16);

/**
 * /carry's live trades: the funding leg (a dollar loan market from a real lending venue, USDT at its longest term on
 * 10,000 by default, all picked by the caller through the returned setters), the Kairos fixed rate it locks plus the
 * protocol fee annualized, and every yield card priced against it, best carry first. Moved out of app/carry/page.tsx
 * unchanged.
 */
export const useCarryOpportunities = () => {
  const { targetNetwork } = useTargetNetwork();
  const onCarryChain = targetNetwork.id === CARRY_CHAIN_ID;
  const { groups, isLoading: groupsLoading } = useFixRateMarketGroups();
  const { data: yields, isLoading: yieldsLoading, isError: yieldsError } = useCarryYields();

  // --- Funding leg: the Kairos fixed rate every card is priced against ---
  const tokens = useMemo(() => Array.from(new Set(groups.map(g => g.swapToken.toLowerCase()))), [groups]);
  const symbols = useAssetSymbols(tokens, targetNetwork.id);
  // Only dollar loans whose rate is read on-chain from a real lending venue — never a test token or
  // a keeper-fed oracle whose feed may have stopped.
  // useAssetSymbols has no loading flag: tokens known but no symbols yet means the reads are in flight.
  const symbolsLoading = tokens.length > 0 && Object.keys(symbols).length === 0;
  const usdGroups = useMemo(
    () =>
      onCarryChain
        ? groups.filter(
            g =>
              USD_SYMBOL.test(symbols[g.swapToken.toLowerCase()] ?? "") &&
              isLendingVenueRate(g.description) &&
              g.options.some(isLoanTerm),
          )
        : [],
    [groups, symbols, onCarryChain],
  );

  const [groupKey, setGroupKey] = useState<string>();
  const [marketId, setMarketId] = useState<string>();
  const [notionalInput, setNotionalInput] = useState(DEFAULT_NOTIONAL);
  const [debouncedNotional, setDebouncedNotional] = useState(DEFAULT_NOTIONAL);

  useEffect(() => {
    if (usdGroups.length && !usdGroups.some(g => g.key === groupKey)) {
      const preferred = usdGroups.find(g => DEFAULT_SYMBOL.test(symbols[g.swapToken.toLowerCase()] ?? ""));
      setGroupKey((preferred ?? usdGroups[0]).key);
    }
  }, [usdGroups, groupKey, symbols]);
  const group = usdGroups.find(g => g.key === groupKey);

  const loanOptions = useMemo(() => (group?.options ?? []).filter(isLoanTerm), [group]);
  // Default to the longest tenor: carry trades are held for weeks, not hours.
  useEffect(() => {
    if (loanOptions.length && !loanOptions.some(o => o.marketId === marketId)) {
      setMarketId(loanOptions[loanOptions.length - 1]?.marketId);
    }
  }, [loanOptions, marketId]);
  const option = loanOptions.find(o => o.marketId === marketId);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedNotional(notionalInput), 500);
    return () => clearTimeout(t);
  }, [notionalInput]);

  const swapToken = group?.swapToken;
  const tokenSymbol = (swapToken && symbols[swapToken.toLowerCase()]) || "";
  const { data: decimals } = useTokenDecimals(swapToken ?? "", targetNetwork.id);
  const quote = useFixRateQuote(
    option?.market,
    option?.marketId,
    option?.correspondingMarketId,
    debouncedNotional,
    decimals,
  );
  const notional = Number(debouncedNotional) || 0;
  const fixedPct = notionalInput === debouncedNotional ? wadToPct(quote.allInRateWad) : undefined;
  // The upfront protocol fee, annualized over the term and added to the borrow leg — a card is only
  // profitable if the asset beats the fixed rate AND the fee.
  const feePct =
    quote.protocolFee !== undefined && decimals !== undefined && notional > 0 && option
      ? (((Number(quote.protocolFee) / 10 ** decimals / notional) * SECONDS_PER_YEAR) / option.swapTermSeconds) * 100
      : undefined;
  const borrowPct = fixedPct !== undefined && feePct !== undefined ? fixedPct + feePct : undefined;
  const quoteBlocked = quote.exceedsLiquidity || quote.belowMinimum;

  // Quote watchdog: restarts whenever the quote inputs change, cleared once a rate arrives. Keyed on
  // the market id, not the option object — useFixRateMarketGroups rebuilds its option objects every
  // render, which would otherwise reset the timer (and the stalled flag) on each render.
  const quoteMarketId = option?.marketId;
  const hasBorrowRate = borrowPct !== undefined;
  const [quoteStalled, setQuoteStalled] = useState(false);
  useEffect(() => {
    setQuoteStalled(false);
    if (hasBorrowRate || !quoteMarketId || !(notional > 0)) return;
    const t = setTimeout(() => setQuoteStalled(true), QUOTE_STALL_MS);
    return () => clearTimeout(t);
  }, [hasBorrowRate, quoteMarketId, notional]);

  // --- Cards: profitable only, best carry first ---
  const termSeconds = option?.swapTermSeconds;
  const { profitable, hiddenCount } = useMemo(() => {
    const all = yields?.opportunities ?? [];
    if (borrowPct === undefined || !termSeconds) return { profitable: [], hiddenCount: 0 };
    const nowSec = Math.floor(Date.now() / 1000);
    const winners = all
      .map(o => ({ o, carryPct: effectiveCarryPct(o, borrowPct, termSeconds, nowSec) }))
      .filter(c => c.carryPct > 0)
      .sort((a, b) => b.carryPct - a.carryPct);
    return { profitable: winners, hiddenCount: all.length - winners.length };
  }, [yields, borrowPct, termSeconds]);

  // Borrow Fixed opens the Aave loan and fixes its rate in one transaction; it prefills from these params.
  const lockHref =
    option && tokenSymbol
      ? `/borrow?asset=${encodeURIComponent(tokenSymbol)}&term=${termDaysOf(option.swapTermSeconds)}&amount=${encodeURIComponent(debouncedNotional)}&src=carry`
      : "/borrow?src=carry";
  // The BUY_FIXED market the lock opens on Borrow Fixed. "Market Viewed" for each one shown, the default
  // included ("Market Selected" counts picks by hand only).
  const lockMarket = marketLabel(tokenSymbol, option?.swapTermSeconds, option?.market.rateType);

  return {
    onCarryChain,
    groupsLoading,
    yields,
    yieldsLoading,
    yieldsError,
    symbols,
    symbolsLoading,
    usdGroups,
    groupKey,
    setGroupKey,
    marketId,
    setMarketId,
    notionalInput,
    setNotionalInput,
    group,
    loanOptions,
    option,
    tokenSymbol,
    quote,
    notional,
    fixedPct,
    feePct,
    borrowPct,
    quoteBlocked,
    quoteStalled,
    profitable,
    hiddenCount,
    lockHref,
    lockMarket,
  };
};
