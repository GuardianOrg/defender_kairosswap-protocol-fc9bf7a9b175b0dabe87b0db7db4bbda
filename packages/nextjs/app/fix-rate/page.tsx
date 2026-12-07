"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { NextPage } from "next";
import { formatUnits, parseUnits } from "viem";
import { useAccount } from "wagmi";
import { ConnectGate } from "~~/components/ConnectGate";
import { DetectedPositionsSelect, FixRatePositionEntry } from "~~/components/DetectedPositionsSelect";
import { FixRateStressTest } from "~~/components/FixRateStressTest";
import { FixRateSuccessModal, FixRateSuccessSummary } from "~~/components/FixRateSuccessModal";
import { InfoTip } from "~~/components/InfoTip";
import { RateLockSchematic } from "~~/components/RateLockSchematic";
import { TermSegmentedControl } from "~~/components/TermSegmentedControl";
import { ProtectionBand } from "~~/components/fixedRateLoan/ProtectionBand";
import { EmptyState } from "~~/components/ui/EmptyState";
import { LoadingState } from "~~/components/ui/LoadingState";
import { LocaleNumberInput } from "~~/components/ui/LocaleNumberInput";
import { SectionHeader } from "~~/components/ui/SectionHeader";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useTokenPricesUsd } from "~~/hooks/useIndexer";
import { fx } from "~~/services/fx/fx";
import { protectionBand } from "~~/utils/aave/math";
import { marketLabel, useMarketPick, useMarketViewed } from "~~/utils/analytics";
import {
  FixRateMarketGroup,
  FixRateMarketOption,
  formatRateSourceLabel,
  useAssetSymbols,
  useBuyFixedSubmit,
  useCurrentVariableRate,
  useFixRateMarketGroups,
  useFixRateQuote,
} from "~~/utils/fixRate";
import { MIN_LOAN_TERM_SECONDS } from "~~/utils/fixedRateLoan/markets";
import { calculateLpCollateral } from "~~/utils/orderCalculations";
import { indexerChainName, notification } from "~~/utils/scaffold-eth";
import { extractErrorCode } from "~~/utils/scaffold-eth/friendlyError";
import { formatSwapTerm, useTokenDecimals } from "~~/utils/swapMarkets";
import { findMatchingGroup, useReportUnmatchedPositions, useWalletPositions } from "~~/utils/walletPositions";

const PAGE_SUBTITLE =
  "Fix the rate on your Aave V3 USDC or USDT loan, within a protected range. No refinancing, no migration.";

// WAD (1e18) → "X.XX%" for display.
const formatPct = (wad: bigint | undefined): string => {
  if (wad === undefined) return "--";
  const sign = wad < 0n ? "-" : "";
  const abs = wad < 0n ? -wad : wad;
  return `${sign}${(Number(abs) / 1e16).toFixed(2)}%`;
};

// token base units → "1,234.56" (no symbol).
const formatAmount = (value: bigint | null | undefined, decimals: number | undefined): string => {
  if (value === null || value === undefined || !Number.isFinite(decimals) || (decimals as number) < 0) return "--";
  return new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(
    Number(formatUnits(value, decimals as number)),
  );
};

// Group a canonical amount string ("1234.5678") for display, preserving every fraction digit the user
// entered (no rounding) — the success modal must show exactly the notional that was locked on-chain,
// not a 2dp-rounded Number(). Mirrors OrderWidget's formatNotionalDisplay.
const formatCanonicalAmount = (value: string): string => {
  if (!value) return "";
  const [intPart, fracPart] = value.split(".");
  const grouped = (intPart || "0").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fracPart !== undefined ? `${grouped}.${fracPart}` : grouped;
};

// Detected position (base units) → canonical input string, truncated to 2 fraction digits so the
// prefilled balance reads cleanly. Truncation never overstates the loan.
const amountToInputString = (amount: bigint, decimals: number): string => {
  const [intPart, fracPart = ""] = formatUnits(amount, decimals).split(".");
  const frac = fracPart.slice(0, 2).replace(/0+$/, "");
  return frac ? `${intPart}.${frac}` : intPart;
};

// Corner brackets — the blueprint frame motif shared with FixedRateLoansBanner.
const CornerBrackets = () => (
  <>
    <span className="pointer-events-none absolute top-0 left-0 h-4 w-4 border-t-2 border-l-2 border-primary/60" />
    <span className="pointer-events-none absolute top-0 right-0 h-4 w-4 border-t-2 border-r-2 border-primary/60" />
    <span className="pointer-events-none absolute bottom-0 left-0 h-4 w-4 border-b-2 border-l-2 border-primary/60" />
    <span className="pointer-events-none absolute bottom-0 right-0 h-4 w-4 border-b-2 border-r-2 border-primary/60" />
  </>
);

const FixRatePage: NextPage = () => {
  const { address: connectedAddress } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const { priceByToken, isLoading: pricesLoading } = useTokenPricesUsd(indexerChainName(targetNetwork));
  const { groups: allGroups, isLoading: groupsLoading } = useFixRateMarketGroups();
  // Loan terms only: terms under MIN_LOAN_TERM_SECONDS (the 1d markets) are rate-signal markets, not loan
  // products — the same rule /borrow applies (utils/fixedRateLoan/markets.ts). Filtered here rather than in
  // useFixRateMarketGroups because /carry shares that hook. A group left with no loan term is dropped, so every
  // consumer below (asset list, term control, wallet-position matching, deep link) only ever sees loan terms,
  // and the default term (options[0], sorted ascending) is the shortest one that remains.
  const groups = useMemo(
    () =>
      allGroups
        .map(g => ({ ...g, options: g.options.filter(o => o.swapTermSeconds >= MIN_LOAN_TERM_SECONDS) }))
        .filter(g => g.options.length > 0),
    [allGroups],
  );

  // --- Selection state ---
  const [loanBalance, setLoanBalance] = useState("");
  const [debouncedLoan, setDebouncedLoan] = useState("");
  const [selectedToken, setSelectedToken] = useState<string | undefined>(); // lowercased swapToken
  const [selectedGroupKey, setSelectedGroupKey] = useState<string | undefined>();
  // Identify the chosen market by id, not by tenor — a group can hold multiple markets with the same
  // swapTerm (differing leverage/fee curve/base-rate oracle), and resolving by term seconds would make
  // all but the first unreachable.
  const [selectedMarketId, setSelectedMarketId] = useState<string | undefined>();

  // Distinct assets (swapTokens) across the available fixed-rate markets.
  const assetTokens = useMemo(() => {
    const seen = new Map<string, string>();
    groups.forEach(g => {
      const lower = g.swapToken.toLowerCase();
      if (!seen.has(lower)) seen.set(lower, g.swapToken);
    });
    return Array.from(seen.values());
  }, [groups]);
  const tokenSymbols = useAssetSymbols(assetTokens, targetNetwork.id);

  // Default the asset once markets load, and re-clamp if the selected asset is no longer available
  // (e.g. a network switch swaps in a different market set) so the rate/tenor selects don't go stale.
  useEffect(() => {
    if (assetTokens.length === 0) return;
    if (!selectedToken || !assetTokens.some(t => t.toLowerCase() === selectedToken)) {
      setSelectedToken(assetTokens[0].toLowerCase());
    }
  }, [assetTokens, selectedToken]);

  // Borrow-rate sources available for the selected asset.
  const assetGroups = useMemo(
    () => groups.filter(g => g.swapToken.toLowerCase() === selectedToken),
    [groups, selectedToken],
  );

  // Default/clamp the borrow-rate selection to the chosen asset.
  useEffect(() => {
    if (assetGroups.length === 0) return;
    if (!assetGroups.some(g => g.key === selectedGroupKey)) setSelectedGroupKey(assetGroups[0].key);
  }, [assetGroups, selectedGroupKey]);

  const selectedGroup = useMemo(
    () => assetGroups.find(g => g.key === selectedGroupKey),
    [assetGroups, selectedGroupKey],
  );

  // Reset/clamp the market selection when the group changes.
  useEffect(() => {
    if (!selectedGroup) return;
    const hasMarket = selectedGroup.options.some(o => o.marketId === selectedMarketId);
    if (!hasMarket) setSelectedMarketId(selectedGroup.options[0]?.marketId);
  }, [selectedGroup, selectedMarketId]);

  const selectedOption = useMemo(
    () => selectedGroup?.options.find(o => o.marketId === selectedMarketId),
    [selectedGroup, selectedMarketId],
  );

  // Debounce the loan balance for quoting (matches OrderWidget's 500ms).
  useEffect(() => {
    const t = setTimeout(() => setDebouncedLoan(loanBalance), 500);
    return () => clearTimeout(t);
  }, [loanBalance]);

  const swapToken = selectedToken;
  const tokenSymbol = (selectedToken && tokenSymbols[selectedToken]) || "";
  const { data: decimalsRaw } = useTokenDecimals(swapToken ?? "", targetNetwork.id);
  const decimals = decimalsRaw ?? NaN; // NaN while the read is in flight; downstream guards on Number.isFinite

  // Approximate USD value of the entered loan amount (indexer price feed).
  const tokenPriceUsd = selectedToken ? priceByToken.get(selectedToken) : undefined;
  const loanUsd =
    tokenPriceUsd !== undefined && Number(loanBalance) > 0 ? Number(loanBalance) * tokenPriceUsd : undefined;

  const market = selectedOption?.market;
  const marketId = selectedOption?.marketId;
  const correspondingMarketId = selectedOption?.correspondingMarketId;

  const quote = useFixRateQuote(market, marketId, correspondingMarketId, debouncedLoan, decimals);
  const { variableRateWad } = useCurrentVariableRate(marketId);

  // --- Wallet position discovery: debt / yield on every registered venue (utils/walletPositions) ---
  const { positions, isLoading: positionsLoading } = useWalletPositions({
    chainId: targetNetwork.id,
    user: connectedAddress,
  });
  // Pair each position with the market group it can be fixed on; undefined = no market yet.
  const positionEntries = useMemo<FixRatePositionEntry[]>(
    () => positions.map(position => ({ position, group: findMatchingGroup(position, groups) })),
    [positions, groups],
  );
  // "Unmatched" is only meaningful once both the scan and the market list have settled.
  const positionsReady = !!connectedAddress && !positionsLoading && !groupsLoading;
  // Demand reports additionally wait for prices, so the one-shot payload carries a USD figure.
  useReportUnmatchedPositions({
    address: connectedAddress,
    entries: positionEntries,
    ready: positionsReady && !pricesLoading,
    priceByToken,
  });

  const [selectedPositionId, setSelectedPositionId] = useState<string | undefined>();
  // The selection only stands while the widget still points at that position's asset + market — if
  // the user switches either by hand, the "prefilled from" hint must not lie.
  const activeEntry = useMemo(() => {
    const entry = positionEntries.find(e => e.position.id === selectedPositionId);
    return entry?.group && entry.group.key === selectedGroupKey && entry.position.assetLower === selectedToken
      ? entry
      : undefined;
  }, [positionEntries, selectedPositionId, selectedGroupKey, selectedToken]);
  const activeAmountInput = activeEntry
    ? amountToInputString(activeEntry.position.amountRaw, activeEntry.position.assetDecimals)
    : undefined;

  const loanTouchedRef = useRef(false);

  // Deep link from /carry (`?market=<marketId>&amount=<whole units>`): applied once, when the
  // market list containing it has loaded. Read from window rather than useSearchParams so the page
  // needs no Suspense boundary. Latches only on a match: if the page first loads another network's
  // markets, the link still applies once the right network's list arrives. An unknown id is ignored.
  // The id is looked up in the UNFILTERED list, so a link to a hidden short term (1d) still finds its
  // rate source and lands on that source's first loan term. Ids compare case-insensitively, and the
  // selection always stores the market's own id string (the term control and clamp match it exactly).
  const deepLinkAppliedRef = useRef(false);
  // Set when the linked term is hidden (1d) and the link landed on a different term, so the page can say so
  // instead of silently quoting another tenor than the one the user picked on /carry.
  const [replacedLink, setReplacedLink] = useState<{ fromSeconds: number; toMarketId: string } | undefined>();
  useEffect(() => {
    if (deepLinkAppliedRef.current || groups.length === 0) return;
    const params = new URLSearchParams(window.location.search);
    const linkedMarket = params.get("market")?.toLowerCase();
    if (!linkedMarket) return;
    const isLinked = (o: FixRateMarketOption) => o.marketId.toLowerCase() === linkedMarket;
    const source = allGroups.find(g => g.options.some(isLinked));
    const group = source && groups.find(g => g.key === source.key);
    if (!source || !group) return;
    const option = group.options.find(isLinked) ?? group.options[0];
    const linkedOption = source.options.find(isLinked);
    deepLinkAppliedRef.current = true;
    if (linkedOption && !isLinked(option)) {
      setReplacedLink({ fromSeconds: linkedOption.swapTermSeconds, toMarketId: option.marketId });
    }
    setSelectedToken(group.swapToken.toLowerCase());
    setSelectedGroupKey(group.key);
    setSelectedMarketId(option.marketId);
    const amount = params.get("amount");
    if (amount && /^\d+(\.\d+)?$/.test(amount)) {
      loanTouchedRef.current = true;
      setLoanBalance(amount);
    }
  }, [groups, allGroups]);
  // Selecting a position drives all three inputs at once: asset, rate source, and balance.
  const applyPosition = useCallback((entry: FixRatePositionEntry | undefined) => {
    if (!entry?.group) {
      setSelectedPositionId(undefined);
      return;
    }
    setSelectedPositionId(entry.position.id);
    setSelectedToken(entry.position.assetLower);
    setSelectedGroupKey(entry.group.key);
    setLoanBalance(amountToInputString(entry.position.amountRaw, entry.position.assetDecimals));
  }, []);

  // Auto-select once per (wallet, chain) when exactly one position is fixable and the user hasn't
  // typed — the single-loan case prefills silently; several fixable positions wait for a choice.
  const autoSelectKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!positionsReady || !connectedAddress) return;
    const key = `${connectedAddress.toLowerCase()}-${targetNetwork.id}`;
    if (autoSelectKeyRef.current === key) return;
    autoSelectKeyRef.current = key;
    const fixable = positionEntries.filter(e => e.group);
    if (fixable.length === 1 && !loanTouchedRef.current && loanBalance === "") applyPosition(fixable[0]);
  }, [positionsReady, connectedAddress, targetNetwork.id, positionEntries, loanBalance, applyPosition]);

  const handleLoanChange = (value: string) => {
    loanTouchedRef.current = true;
    setLoanBalance(value);
  };

  // "Market Selected" for a pick by hand that changes the market, with the market it lands on: like the
  // clamp effect above, a rate source keeps the current market when it offers it, else takes its first
  // term. Never called for the defaults, the deep link or the single-position auto-apply.
  const pickMarket = useMarketPick();
  const trackMarketPick = (
    group: FixRateMarketGroup | undefined,
    symbol: string | undefined,
    marketId = selectedMarketId,
  ) => {
    const option = group && (group.options.find(o => o.marketId === marketId) ?? group.options[0]);
    if (!option || option.marketId === selectedMarketId) return;
    pickMarket(marketLabel(symbol, option.swapTermSeconds, option.market.rateType));
  };
  // "Market Viewed" for each market the page lands on, the defaults, the deep link and a detected position
  // included ("Market Selected" counts picks by hand only).
  useMarketViewed(marketLabel(tokenSymbol, selectedOption?.swapTermSeconds, selectedOption?.market.rateType));

  const submit = useBuyFixedSubmit({
    market,
    marketId,
    tokenSymbol,
    notionalWhole: loanBalance,
    decimals,
    quote,
    onBehalfOf: connectedAddress,
  });

  const [isWorking, setIsWorking] = useState(false);
  const [successHash, setSuccessHash] = useState<`0x${string}` | undefined>();
  // Snapshot of the locked position for the success modal — captured before inputs are cleared.
  const [lockedSummary, setLockedSummary] = useState<FixRateSuccessSummary | null>(null);

  const savingsWad =
    variableRateWad !== undefined && quote.allInRateWad !== undefined
      ? variableRateWad - quote.allInRateWad
      : undefined;

  const hasLoanInput = !!loanBalance && Number(loanBalance) > 0;
  // The quote is computed from debouncedLoan, but submit sends the live loanBalance as the
  // notional. Treat the quote as not-ready until the debounce catches up to the live input, so the
  // displayed rate and the submitted notional/collateral cap always match — otherwise a fast click
  // during the 500ms window locks a position the maxTotalIn cap wasn't sized for (same hazard as
  // OrderWidget's E513 guard). Compare the raw strings, not Number(): the debounce copies the exact
  // input string, and a Number() compare can collapse distinct base-unit amounts to one float.
  const quoteReady =
    quote.allInRateWad !== undefined && quote.totalBuyerRequired !== null && loanBalance === debouncedLoan;

  // Protected range at maturity — the same inputs /borrow feeds protectionBand (utils/fixedRateLoan/quote.ts).
  // Only for a quote whose collateral was solved for the notional on screen.
  const band = useMemo(() => {
    if (
      !market ||
      !quoteReady ||
      quote.allInRateWad === undefined ||
      quote.baseRateWad === undefined ||
      quote.requiredCollateral === null ||
      quote.quotedNotionalWhole !== debouncedLoan ||
      !Number.isFinite(decimals)
    ) {
      return undefined;
    }
    let notional: bigint;
    try {
      notional = parseUnits(debouncedLoan, decimals);
    } catch {
      return undefined;
    }
    if (notional <= 0n) return undefined;
    return protectionBand({
      swapRateWad: quote.allInRateWad,
      buyerCollateral: quote.requiredCollateral,
      poolBacking: calculateLpCollateral(notional, quote.baseRateWad, market.swapTerm, market.leverageMultiplier),
      notional,
      termSeconds: Number(market.swapTerm),
      liquidationIncentiveWad: market.liquidationIncentive,
    });
  }, [
    market,
    quoteReady,
    quote.allInRateWad,
    quote.baseRateWad,
    quote.requiredCollateral,
    quote.quotedNotionalWhole,
    debouncedLoan,
    decimals,
  ]);

  const handleAction = async () => {
    if (!submit.isReady) return;
    setIsWorking(true);
    try {
      if (submit.requiresApproval) {
        await submit.approve();
        return; // user clicks again to lock once approved
      }
      const hash = await submit.submit();
      if (hash) {
        fx.celebrate("swapOpened", { title: "Rate locked" });
        setLockedSummary({
          fixedRate: formatPct(quote.allInRateWad),
          loanAmount: formatCanonicalAmount(loanBalance),
          tokenSymbol,
          rateSource: formatRateSourceLabel(selectedGroup?.description, tokenSymbol),
          term: selectedOption ? formatSwapTerm(selectedOption.swapTermSeconds) : "",
          collateral: `${formatAmount(quote.totalBuyerRequired, decimals)} ${tokenSymbol}`,
        });
        setSuccessHash(hash);
        setLoanBalance("");
      }
    } catch (e) {
      console.error("Fix-rate submit failed", e);
      // simulateContractWriteAndNotifyError / useTransactor already toasted the decoded revert
      // reason (Errors.sol code mapped to a friendly message) — don't bury it under a generic
      // "Transaction failed" toast. Only the slippage reverts get an extra actionable hint.
      const code = extractErrorCode(e);
      if (code === "E510" || code === "E513") {
        notification.error("The rate moved beyond the quote's tolerance. Adjust the amount or try again.");
      }
    } finally {
      setIsWorking(false);
    }
  };

  // Term label: the term only — never the raw market id. When a group carries two markets with the
  // same swapTerm (differing leverage), the leverage disambiguates them in human terms.
  const termLabel = (option: FixRateMarketOption): string => {
    const base = formatSwapTerm(option.swapTermSeconds);
    const sameTerm = selectedGroup?.options.filter(o => o.swapTermSeconds === option.swapTermSeconds) ?? [];
    if (sameTerm.length <= 1) return base;
    const leverage = Number(formatUnits(option.market.leverageMultiplier, 18));
    return `${base} · ${leverage}x`;
  };

  // Plain-number views of the live quote for the illustrative sections below the widget.
  const wadToPct = (wad: bigint | undefined) => (wad === undefined ? undefined : Number(wad) / 1e16);
  const scenarioInputs = {
    amount: Number(loanBalance),
    tokenSymbol,
    termSeconds: selectedOption?.swapTermSeconds,
    termLabel: selectedOption ? formatSwapTerm(selectedOption.swapTermSeconds) : undefined,
    fixedPct: quoteReady ? wadToPct(quote.allInRateWad) : undefined,
  };

  // --- Render ---
  return (
    <div>
      {/* ── Hero band: the product pitch + the rate-lock widget, one viewport ── */}
      <section className="relative overflow-hidden border-b border-base-300">
        {/* Atmosphere: directional wash + soft glows (decorative only) */}
        <div className="pointer-events-none absolute inset-0 bg-gradient-to-br from-primary/10 via-transparent to-success/5" />
        <div className="pointer-events-none absolute -top-32 -left-32 h-96 w-96 rounded-full bg-primary/15 blur-3xl" />
        <div className="pointer-events-none absolute -bottom-40 right-0 h-96 w-96 rounded-full bg-success/10 blur-3xl" />

        <div className="relative container mx-auto px-4 pt-3 pb-16 lg:pt-12 max-w-6xl">
          {/* Below lg the value-prop column dissolves into the grid so the rate lock follows the headline
              and the schematic + disclaimer move under it: the page's main control is on the first screen. */}
          <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,30rem)] lg:gap-16 items-start">
            {/* Value prop — why fix your rate. The widget answers "how". */}
            <div className="max-lg:contents lg:pt-6">
              {/* Below lg the tab opens on the same large title as Markets; the pitch hero is desktop-only. */}
              <SectionHeader title="Fixed rate" subtitle={PAGE_SUBTITLE} className="lg:hidden" />
              <span className="badge badge-outline badge-primary mb-4 md:mb-5 font-mono uppercase tracking-widest max-lg:hidden">
                Variable → Fixed
              </span>
              <h1 className="text-[2.125rem] sm:text-4xl md:text-5xl font-bold leading-[1.08] tracking-tight max-lg:hidden">
                One rate for the term.
                <br />
                Within a protected range.
                <br />
                <span className="text-primary">Your loan stays put.</span>
              </h1>
              <p className="pt-3 md:pt-6 pb-2 text-base md:text-lg text-base-content/70 max-w-xl max-lg:hidden">
                {PAGE_SUBTITLE}
              </p>

              {/* Schematic in a framed panel — the product story in one glance */}
              <div className="relative mt-8 max-w-xl border border-base-content/10 bg-base-100/50 px-4 py-4 sm:px-6 sm:py-5 max-lg:order-last">
                <CornerBrackets />
                <RateLockSchematic className="w-full" />
                {variableRateWad !== undefined && (
                  <p className="mt-3 font-mono text-xs uppercase tracking-widest text-base-content/50 text-center">
                    Current variable rate:{" "}
                    <span className="text-warning font-semibold">{formatPct(variableRateWad)}</span>
                  </p>
                )}
              </div>

              <p className="mt-6 md:mt-8 text-xs text-base-content/50 max-w-xl max-lg:order-last">
                Rates shown are estimates at the time of quoting and are not guaranteed. The fixed rate holds only while
                Aave&apos;s rate averages inside the protected range; outside it the swap closes early (below it, you
                forfeit the swap&apos;s collateral) and your loan continues at the variable rate.
              </p>
            </div>

            {/* Widget column */}
            <div
              id="rate-lock"
              className="w-full max-lg:mt-2 md:max-w-xl lg:max-w-none lg:sticky lg:top-8 justify-self-start lg:justify-self-end scroll-mt-24"
            >
              {groupsLoading ? (
                <LoadingState size="compact" />
              ) : groups.length === 0 ? (
                <EmptyState title="No fixed-rate markets available" subtitle="Check back once markets are live." />
              ) : (
                <div className="relative card bg-base-200 border border-primary/25 shadow-2xl">
                  <CornerBrackets />
                  <div className="card-body gap-5 max-sm:p-5">
                    {/* Card header */}
                    <div className="flex items-center justify-between border-b border-base-content/10 pb-4">
                      <span className="font-mono text-sm uppercase tracking-widest text-base-content/70 max-lg:[font-family:var(--font-dm-sans),sans-serif]! max-lg:text-[17px] max-lg:font-semibold max-lg:normal-case max-lg:tracking-normal max-lg:text-base-content">
                        Rate lock
                      </span>
                      {variableRateWad !== undefined && (
                        <span className="font-mono text-xs text-base-content/60">
                          Variable now: <span className="text-warning font-semibold">{formatPct(variableRateWad)}</span>
                        </span>
                      )}
                    </div>

                    {/* Detected wallet positions — selecting one drives asset, rate source and balance */}
                    {connectedAddress && (
                      <DetectedPositionsSelect
                        entries={positionEntries}
                        selectedId={activeEntry?.position.id}
                        onSelect={entry => {
                          applyPosition(entry);
                          trackMarketPick(entry?.group, entry && tokenSymbols[entry.position.assetLower]);
                        }}
                        isLoading={positionsLoading}
                      />
                    )}

                    {/* Loan balance + asset */}
                    <div className="form-control">
                      <label className="label">
                        <span className="label-text font-medium">Your loan balance</span>
                      </label>
                      <div className="flex gap-2 sm:gap-3">
                        <LocaleNumberInput
                          placeholder="0.00"
                          className="input input-bordered input-lg flex-1 min-w-0 font-mono"
                          value={loanBalance}
                          onValueChange={handleLoanChange}
                          maxDecimals={decimals}
                          enterKeyHint="done"
                          autoComplete="off"
                          aria-label="Loan balance"
                        />
                        <select
                          className="select select-bordered select-lg w-24 shrink-0 max-sm:pl-3! max-sm:pr-8! sm:w-28"
                          value={selectedToken ?? ""}
                          onChange={e => {
                            setSelectedToken(e.target.value);
                            setSelectedGroupKey(undefined);
                            trackMarketPick(
                              groups.find(g => g.swapToken.toLowerCase() === e.target.value),
                              tokenSymbols[e.target.value],
                            );
                          }}
                          aria-label="Loan asset"
                        >
                          {assetTokens.map(t => {
                            const lower = t.toLowerCase();
                            return (
                              <option key={lower} value={lower}>
                                {tokenSymbols[lower] || `${t.slice(0, 6)}…`}
                              </option>
                            );
                          })}
                        </select>
                      </div>
                      {(loanUsd !== undefined || activeAmountInput !== undefined) && (
                        <label className="label mt-1 flex-wrap gap-1 whitespace-normal">
                          <span className="label-text-alt text-base-content/60 min-w-0">
                            {loanUsd !== undefined
                              ? `≈ ${new Intl.NumberFormat("en-US", {
                                  style: "currency",
                                  currency: "USD",
                                  maximumFractionDigits: 2,
                                }).format(loanUsd)}`
                              : " "}
                          </span>
                          {activeAmountInput !== undefined && activeAmountInput !== loanBalance && (
                            <button
                              type="button"
                              className="label-text-alt link link-primary no-underline hover:underline min-w-0 text-left max-lg:py-2"
                              onClick={() => {
                                loanTouchedRef.current = true;
                                setLoanBalance(activeAmountInput);
                              }}
                            >
                              Use detected balance: {formatCanonicalAmount(activeAmountInput)} {tokenSymbol}
                            </button>
                          )}
                          {activeEntry && activeAmountInput === loanBalance && (
                            <span className="label-text-alt text-success min-w-0">
                              ✓ Prefilled from your {activeEntry.position.adapterName} {activeEntry.position.label}
                            </span>
                          )}
                        </label>
                      )}
                    </div>

                    {/* Borrow-rate source (filtered to the chosen asset) */}
                    <div className="form-control">
                      <label className="label">
                        <span className="label-text font-medium">Your borrow rate</span>
                      </label>
                      <select
                        className="select select-bordered w-full"
                        value={selectedGroupKey ?? ""}
                        onChange={e => {
                          setSelectedGroupKey(e.target.value);
                          trackMarketPick(
                            assetGroups.find(g => g.key === e.target.value),
                            tokenSymbol,
                          );
                        }}
                      >
                        {assetGroups.map(g => (
                          <option key={g.key} value={g.key}>
                            {formatRateSourceLabel(g.description, tokenSymbol)}
                          </option>
                        ))}
                      </select>
                    </div>

                    {/* Term */}
                    <div className="form-control">
                      <label className="label">
                        <span className="label-text font-medium">Lock in a fixed rate for</span>
                      </label>
                      <TermSegmentedControl
                        ariaLabel="Fixed-rate term"
                        options={(selectedGroup?.options ?? []).map(o => ({ value: o.marketId, label: termLabel(o) }))}
                        value={selectedMarketId}
                        onChange={id => {
                          setReplacedLink(undefined); // a term picked by hand no longer needs the deep-link notice
                          setSelectedMarketId(id);
                          trackMarketPick(selectedGroup, tokenSymbol, id);
                        }}
                      />
                      {replacedLink && replacedLink.toMarketId === selectedMarketId && selectedOption && (
                        <p className="mt-2 text-xs text-base-content/70" role="status">
                          The {formatSwapTerm(replacedLink.fromSeconds)} term you followed isn&apos;t offered for rate
                          locks, so {formatSwapTerm(selectedOption.swapTermSeconds)} is selected. Its fixed rate may
                          differ from the one you saw.
                        </p>
                      )}
                    </div>

                    {/* Quote */}
                    {hasLoanInput && (
                      <div className="relative bg-base-100 border border-base-content/10 p-5 flex flex-col gap-3">
                        <div className="flex justify-between items-end">
                          <span className="text-base-content/70">
                            Fixed rate you pay
                            <InfoTip width="w-72">
                              The swap pays you the market variable rate, currently {formatPct(variableRateWad)}, which
                              offsets the interest on your existing loan. Net result: you effectively pay this fixed
                              rate, before the protocol fee, while the rate averages inside the protected range.
                              Settlement uses an approximation of the time-weighted average rate over the term.
                            </InfoTip>
                          </span>
                          <span className="font-mono text-3xl font-bold text-primary leading-none">
                            {quoteReady ? formatPct(quote.allInRateWad) : "…"}
                          </span>
                        </div>

                        {savingsWad !== undefined && quoteReady && (
                          <div className="text-sm text-right">
                            {savingsWad > 0n ? (
                              <span className="text-success">
                                ≈ {formatPct(savingsWad)} below today&apos;s variable rate
                              </span>
                            ) : (
                              <span className="text-base-content/60">
                                ≈ {formatPct(-savingsWad)} above today&apos;s variable rate
                              </span>
                            )}
                          </div>
                        )}

                        {quoteReady && quote.exceedsLiquidity ? (
                          // The pool can't back this notional (buySwap would revert E508). Show the cap
                          // instead of a cost breakdown the buyer can't actually transact on.
                          <div className="alert alert-error py-2 text-xs text-base-content/80!">
                            <span>
                              This amount is larger than the liquidity available to fix right now
                              {quote.availableLiquidity !== null &&
                                ` (max ≈ ${formatAmount(quote.availableLiquidity, decimals)} ${tokenSymbol})`}
                              . Try a smaller balance.
                            </span>
                          </div>
                        ) : quoteReady && quote.belowMinimum ? (
                          // Collateral would land below the market's minimum (buySwap would revert E503).
                          <div className="alert alert-error py-2 text-xs text-base-content/80!">
                            <span>
                              This amount is too small to fix on this term
                              {quote.minNotionalRequired !== null &&
                                ` (min ≈ ${formatAmount(quote.minNotionalRequired, decimals)} ${tokenSymbol})`}
                              . Try a larger balance.
                            </span>
                          </div>
                        ) : (
                          <>
                            <div className="divider my-0" />

                            {/* Cost breakdown — mirrors OrderWidget (protocol fee as its own line item). Amounts
                            are gated on quoteReady so the debounce window never shows a stale quote's numbers. */}
                            <div className="flex justify-between text-sm">
                              <span className="text-base-content/70">Protocol fee</span>
                              <span className="font-mono">
                                {quoteReady ? `${formatAmount(quote.protocolFee, decimals)} ${tokenSymbol}` : "…"}
                              </span>
                            </div>

                            <div className="flex justify-between items-baseline">
                              <span className="text-base-content/70">
                                Required collateral
                                <InfoTip width="w-64">
                                  Posted at swap entry. The collateral and refundable liquidation bounty come back at
                                  settlement, plus any gain (up to the top of the protected range) or minus any loss.
                                  The protocol fee is paid upfront and not returned.
                                </InfoTip>
                              </span>
                              <span className="font-mono text-lg font-bold text-warning">
                                {quoteReady
                                  ? `${formatAmount(quote.totalBuyerRequired, decimals)} ${tokenSymbol}`
                                  : "…"}
                              </span>
                            </div>

                            {quoteReady && <ProtectionBand band={band} tokenSymbol={tokenSymbol} />}
                          </>
                        )}
                      </div>
                    )}

                    {/* Action — <ConnectGate> enforces the geofence + ToS gate and renders this only once connected. */}
                    <ConnectGate className="w-full">
                      {() => {
                        const busy = isWorking || submit.isApproving || submit.isSubmitting;
                        const disabled = busy || !hasLoanInput || !quoteReady || !submit.isReady;
                        return (
                          <button
                            className="btn btn-primary btn-lg w-full max-lg:min-h-13!"
                            onClick={handleAction}
                            disabled={disabled}
                          >
                            {busy ? (
                              <span className="loading loading-spinner loading-sm" />
                            ) : hasLoanInput && quoteReady && submit.insufficientBalance ? (
                              // The wallet can't fund the collateral pull — say so instead of a
                              // dead "Lock my rate" button (or a doomed transferFrom).
                              `Insufficient ${tokenSymbol || "token"} balance`
                            ) : submit.requiresApproval ? (
                              `Approve ${tokenSymbol || "token"}`
                            ) : (
                              "Lock my rate"
                            )}
                          </button>
                        );
                      }}
                    </ConnectGate>

                    <p className="text-xs text-base-content/50 text-center">
                      Collateral and bounty are returned at settlement, plus or minus the rate difference. Max loss: the
                      collateral, liquidation bounty and protocol fee you post.
                    </p>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* ── How it works ── */}
      <section className="container mx-auto px-4 py-12 md:py-16 max-w-6xl">
        <h2 className="text-3xl font-bold tracking-tight mb-6 md:mb-10">How it works</h2>
        <div className="grid md:grid-cols-3 gap-8 md:gap-10">
          <div className="border-t-2 border-primary/50 pt-5">
            <h3 className="font-semibold text-lg">Your loan stays where it is</h3>
            <p className="text-sm text-base-content/70 mt-2">
              For USDC and USDT loans on Aave V3, on Ethereum. Your loan stays there and we never touch it. You buy a
              swap on Aave V3&apos;s variable borrow rate, the same rate your loan accrues, funded by a separate USDC or
              USDT deposit from your wallet.
            </p>
          </div>
          <div className="border-t-2 border-primary/50 pt-5">
            <h3 className="font-semibold text-lg">The swap offsets your interest</h3>
            <p className="text-sm text-base-content/70 mt-2">
              The swap pays you the variable rate, cancelling out your loan&apos;s interest, while you pay one fixed
              rate. Your effective borrowing cost is set on day one, while Aave&apos;s rate averages inside the
              protected range shown with your quote.
            </p>
          </div>
          <div className="border-t-2 border-primary/50 pt-5">
            <h3 className="font-semibold text-lg">Settle at expiry</h3>
            <p className="text-sm text-base-content/70 mt-2">
              At the end of the term the payments are netted and your collateral and bounty come back, plus any gain if
              Aave&apos;s rate averaged above your fixed rate (up to the top of the protected range), or minus any loss
              if it averaged below. Max loss: the collateral, liquidation bounty and protocol fee you post.
            </p>
          </div>
        </div>
      </section>

      <FixRateStressTest
        {...scenarioInputs}
        variablePct={wadToPct(variableRateWad)}
        capPct={wadToPct(band?.capWad)}
        floorPct={wadToPct(band?.floorWad)}
      />

      {/* ── Cross-link: the same lock, used to fund a carry trade ── */}
      <section className="container mx-auto px-4 pb-16 max-w-6xl">
        <div className="card bg-base-200 border border-success/30">
          <div className="card-body md:flex-row md:items-center md:justify-between gap-4">
            <div>
              <h2 className="card-title">Borrowing to earn?</h2>
              <p className="text-sm text-base-content/70">
                See yields that currently beat today&apos;s fixed cost. Your borrow cost is locked within a protected
                range; the yield usually isn&apos;t.
              </p>
            </div>
            <Link href="/carry" className="btn btn-success btn-outline max-md:min-h-12!">
              View carry trades
            </Link>
          </div>
        </div>
      </section>

      <FixRateSuccessModal
        open={!!successHash}
        onClose={() => {
          setSuccessHash(undefined);
          setLockedSummary(null);
        }}
        summary={lockedSummary}
      />
    </div>
  );
};

export default FixRatePage;
