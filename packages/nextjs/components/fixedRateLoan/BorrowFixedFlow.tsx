"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { Address, erc20Abi, formatUnits, parseEventLogs, parseUnits } from "viem";
import { useAccount, useBalance, useReadContracts } from "wagmi";
import { ConnectGate } from "~~/components/ConnectGate";
import { FixRateStressTest } from "~~/components/FixRateStressTest";
import { FixRateSuccessModal, SuccessRow } from "~~/components/FixRateSuccessModal";
import { ProtectionBand } from "~~/components/fixedRateLoan/ProtectionBand";
import { Fact } from "~~/components/guided/Fact";
import { Question } from "~~/components/guided/Question";
import { Tile } from "~~/components/guided/Tile";
import { SERIF } from "~~/components/guided/serif";
import { EmptyState } from "~~/components/ui/EmptyState";
import { LoadingState } from "~~/components/ui/LoadingState";
import { LocaleNumberInput } from "~~/components/ui/LocaleNumberInput";
import deployedContracts from "~~/contracts/deployedContracts";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useGlobalState } from "~~/services/store/store";
import { FIXED_RATE_LOAN_ROUTER_ABI } from "~~/utils/aave/abis";
import { COLLATERAL_OPTIONS, CollateralOption, collateralReserves } from "~~/utils/aave/addresses";
import { borrowHeadroom, supplyHeadroom, useAaveSnapshot } from "~~/utils/aave/hooks";
import {
  EMPTY_ACCOUNT,
  RISK_PRESETS,
  RiskPresetId,
  aprToApy,
  aprToTermRate,
  ceilToDecimalsString,
  positionAfter,
  rayToApr,
  requiredCollateralTokens,
} from "~~/utils/aave/math";
import { marketLabel, useMarketPick, useMarketViewed } from "~~/utils/analytics";
import {
  LONGER_TERMS,
  LoanMarket,
  REFERENCE_LOAN_TOKENS,
  formatDate,
  formatHealthFactor,
  formatPct,
  formatPctWad,
  formatTokenAmount,
  formatUsd,
  healthFactorClass,
  reportTermPreference,
  termDaysOf,
  useFixedRateLoanQuote,
  useLoanMarkets,
  useOpenFixedRateLoan,
  useTermRates,
} from "~~/utils/fixedRateLoan";
import { getBlockExplorerAddressLink, indexerChainName } from "~~/utils/scaffold-eth";
import { formatSwapTerm } from "~~/utils/swapMarkets";
import { createdSwapFromReceipt } from "~~/utils/swapReceipt";
import TOKEN_IMAGES from "~~/utils/tokenImgs";

const WAD = 10n ** 18n;
const YEAR = 31_536_000n;
/** Below this the page refuses to open the loan — a small price move would liquidate it. */
const MIN_SAFE_HF = 1.1;

const isLongDays = (days: number) => days >= LONGER_TERMS[0].days;

const TOKEN_NAMES: Record<string, string> = { USDC: "USD Coin", USDT: "Tether USD" };

/** A starting point for the flow: the stablecoin's symbol, a live term in days and an amount in whole units. */
export interface BorrowFixedPreset {
  asset?: string;
  termDays?: number;
  amount?: string;
}

/** The swap a successful open created, as `createdSwapFromReceipt` reads it from the receipt. */
export type OpenedLoan = NonNullable<ReturnType<typeof createdSwapFromReceipt>>;

/**
 * Borrow Fixed: the one-transaction fixed-rate Aave loan. `/borrow` renders it as the page ("page"); the quest
 * dashboard renders it in a sheet ("sheet"), which drops the hero, the explainer and the stress test, keeps the
 * disclosure, and stacks to one column. `initial` takes the place of the page's `?asset=&term=&amount=` deep link,
 * under the same checks. Moved here from app/borrow/page.tsx unchanged otherwise.
 */
export const BorrowFixedFlow = ({
  variant = "page",
  initial,
  surface = "borrow",
  onOpened,
  onBusyChange,
}: {
  variant?: "page" | "sheet";
  initial?: BorrowFixedPreset;
  /** Analytics surface the term preference is reported under. */
  surface?: string;
  /** Called once the loan's transaction is mined, with the swap it created. */
  onOpened?: (created: OpenedLoan | undefined) => void;
  /** Reports while an approval, signature or the open is in flight, so a host sheet can refuse to close. */
  onBusyChange?: (busy: boolean) => void;
}) => {
  const sheet = variant === "sheet";
  const { address: user } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const chainId = targetNetwork.id;
  const addOptimisticSwap = useGlobalState(s => s.addOptimisticSwap);
  const { markets, router, isLoading: marketsLoading } = useLoanMarkets(chainId);
  const collateralOptions = useMemo(() => COLLATERAL_OPTIONS[chainId] ?? [], [chainId]);

  // ── Selection ──────────────────────────────────────────────────────
  const [borrowAssetKey, setBorrowAssetKey] = useState<string | undefined>();
  // The term is held as a length, not a market, so it can be picked before the stablecoin and survive a switch.
  const [termDays, setTermDays] = useState<number | undefined>();
  const [loanInput, setLoanInput] = useState("");
  const [debouncedLoan, setDebouncedLoan] = useState("");
  const [collateralSymbol, setCollateralSymbol] = useState("ETH");
  const [presetId, setPresetId] = useState<RiskPresetId>("balanced");
  const [collateralOverride, setCollateralOverride] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  // Longer terms aren't offered yet: picking one records the preference and shows "coming soon".
  const [showLonger, setShowLonger] = useState(false);
  const [comingSoonDays, setComingSoonDays] = useState<number | undefined>();

  // The flow starts empty: asset, then term, then amount. Nothing is preselected.
  const loanMarket = markets.find(m => m.borrowAsset.toLowerCase() === borrowAssetKey);
  const option = loanMarket?.options.find(o => termDaysOf(o.swapTermSeconds) === termDays);
  const selectedMarketLabel =
    loanMarket && option ? marketLabel(loanMarket.symbol, option.swapTermSeconds, option.market.rateType) : undefined;
  // "Market Viewed" for each market the loan lands on, the one the carry deep link prefills included
  // ("Market Selected" below counts picks by hand only).
  useMarketViewed(selectedMarketLabel);
  const collateralOption: CollateralOption | undefined =
    collateralOptions.find(o => o.symbol === collateralSymbol) ?? collateralOptions[0];
  const preset = RISK_PRESETS.find(p => p.id === presetId) ?? RISK_PRESETS[1];

  useEffect(() => {
    const t = setTimeout(() => setDebouncedLoan(loanInput), 500);
    return () => clearTimeout(t);
  }, [loanInput]);

  // A new asset, collateral or preset re-derives the suggested collateral; a new term re-asks for acknowledgement.
  useEffect(() => setCollateralOverride(null), [collateralSymbol, presetId, borrowAssetKey]);
  useEffect(() => setAcknowledged(false), [termDays, borrowAssetKey, debouncedLoan]);

  // ── Flow ───────────────────────────────────────────────────────────
  // A term picked before the stablecoin is recorded once the stablecoin is known (the API keys on the asset).
  const pendingTermRecord = useRef<{ days: number; available: boolean } | undefined>(undefined);
  const recordTerm = (market: LoanMarket | undefined, days: number, available: boolean) => {
    if (!market) {
      pendingTermRecord.current = { days, available };
      return;
    }
    pendingTermRecord.current = undefined;
    void reportTermPreference({
      address: user ?? null,
      chainId,
      asset: market.borrowAsset,
      assetSymbol: market.symbol,
      termDays: days,
      available,
      surface,
    });
  };
  const liveDaysOf = (market: LoanMarket | undefined, days: number) =>
    !!market?.options.some(o => termDaysOf(o.swapTermSeconds) === days);

  // Deep link from /carry ("Borrow fixed"): `?asset=USDT&term=90&amount=10000` prefills the stablecoin, term and
  // amount once the markets load. Read from the URL (no useSearchParams, so the page stays static); anything
  // unknown is ignored and the flow starts empty as usual. Market symbols arrive after the markets themselves
  // (useAssetSymbols), so the link is only spent once its asset matches, and never once the visitor has picked one.
  const deepLinkApplied = useRef(false);
  useEffect(() => {
    if (deepLinkApplied.current) return;
    const params = initial
      ? new URLSearchParams(
          Object.entries({ asset: initial.asset, term: initial.termDays?.toString(), amount: initial.amount }).filter(
            (e): e is [string, string] => e[1] !== undefined,
          ),
        )
      : new URLSearchParams(window.location.search);
    const asset = params.get("asset")?.toLowerCase();
    if (!asset || borrowAssetKey !== undefined) {
      deepLinkApplied.current = true;
      return;
    }
    const market = markets.find(m => m.symbol.toLowerCase() === asset);
    if (!market) return;
    deepLinkApplied.current = true;
    setBorrowAssetKey(market.borrowAsset.toLowerCase());
    const days = Number(params.get("term"));
    if (market.options.some(o => termDaysOf(o.swapTermSeconds) === days)) setTermDays(days);
    const amount = params.get("amount");
    if (amount && /^\d+(\.\d+)?$/.test(amount)) setLoanInput(amount);
    // `initial` is read once, like the URL it stands in for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markets, borrowAssetKey]);
  // "Market Selected" for a pick by hand that lands on a market (a stablecoin with a live term), never the deep link.
  const pickMarket = useMarketPick();
  const trackMarketPick = (market: LoanMarket | undefined, days: number | undefined) => {
    const picked = market?.options.find(o => termDaysOf(o.swapTermSeconds) === days);
    // Re-clicking the market already selected (e.g. the one the carry deep link prefilled) isn't a pick.
    if (!market || !picked || picked.marketId === option?.marketId) return;
    pickMarket(marketLabel(market.symbol, picked.swapTermSeconds, picked.market.rateType));
  };
  const selectAsset = (borrowAsset: string) => {
    const market = markets.find(m => m.borrowAsset.toLowerCase() === borrowAsset.toLowerCase());
    setBorrowAssetKey(borrowAsset.toLowerCase());
    // Keep the chosen term when the new stablecoin offers it.
    if (termDays !== undefined && !liveDaysOf(market, termDays)) setTermDays(undefined);
    const pending = pendingTermRecord.current;
    if (pending) recordTerm(market, pending.days, pending.available);
    trackMarketPick(market, termDays);
  };
  const selectTerm = (days: number) => {
    setTermDays(days);
    setComingSoonDays(undefined);
    setShowLonger(false);
    recordTerm(loanMarket, days, true);
    trackMarketPick(loanMarket, days);
  };
  const selectLongerTerm = (days: number) => {
    // Should a longer term go live, it is selectable like any other.
    if (loanMarket && liveDaysOf(loanMarket, days)) return selectTerm(days);
    setTermDays(undefined);
    setComingSoonDays(days);
    recordTerm(loanMarket, days, false);
  };
  const backToTerms = () => {
    setComingSoonDays(undefined);
    setShowLonger(false);
  };
  const comingSoonLabel = LONGER_TERMS.find(t => t.days === comingSoonDays)?.label;
  // Every live term shorter than the "Longer" set, across all stablecoins, so terms show before a coin is picked.
  const mainTermDays = useMemo(
    () =>
      Array.from(
        new Set(markets.flatMap(m => m.options.map(o => termDaysOf(o.swapTermSeconds))).filter(d => !isLongDays(d))),
      ).sort((a, b) => a - b),
    [markets],
  );
  const longTermSelected = termDays !== undefined && isLongDays(termDays);

  // ── Aave state ─────────────────────────────────────────────────────
  const snapshotAssets = useMemo(
    () => [...markets.map(m => m.borrowAsset), ...collateralReserves(chainId)] as Address[],
    [markets, chainId],
  );
  const snapshot = useAaveSnapshot({ chainId, user, assets: snapshotAssets });
  const account = snapshot.account ?? EMPTY_ACCOUNT;
  const borrowReserve = loanMarket ? snapshot.reserves.get(loanMarket.borrowAsset.toLowerCase()) : undefined;
  const collateralReserve = collateralOption ? snapshot.reserves.get(collateralOption.asset.toLowerCase()) : undefined;
  const decimals = borrowReserve?.decimals;
  const symbol = loanMarket?.symbol ?? "";

  const offeredCollateral = useMemo(
    () =>
      collateralOptions.filter(o => {
        const r = snapshot.reserves.get(o.asset.toLowerCase());
        return !r || (r.collateralEnabled && r.isActive && !r.isFrozen && !r.isPaused && r.debtCeiling === 0n);
      }),
    [collateralOptions, snapshot.reserves],
  );

  // Wallet balances for the collateral chips.
  const { data: ethBalance } = useBalance({ address: user, chainId, query: { enabled: !!user } });
  const erc20Options = offeredCollateral.filter(o => o.auth !== "native");
  const { data: tokenBalances } = useReadContracts({
    contracts: erc20Options.map(
      o => ({ address: o.asset, abi: erc20Abi, functionName: "balanceOf", args: [user as Address], chainId }) as const,
    ),
    allowFailure: true,
    query: { enabled: !!user && erc20Options.length > 0, refetchInterval: 30_000 },
  });
  const walletBalanceOf = (o: CollateralOption): bigint | undefined => {
    if (o.auth === "native") return ethBalance?.value;
    const i = erc20Options.indexOf(o);
    const r = tokenBalances?.[i];
    return r?.status === "success" ? (r.result as bigint) : undefined;
  };

  // ── Quote ──────────────────────────────────────────────────────────
  const loanQuote = useFixedRateLoanQuote({
    market: option?.market,
    marketId: option?.marketId,
    correspondingMarketId: option?.correspondingMarketId,
    targetWhole: debouncedLoan,
    decimals,
  });
  const { quote, notional } = loanQuote;

  // Every live term's rate, for every stablecoin: the chosen coin at the entered amount, the rest at a reference size.
  const rateEntries = useMemo(
    () =>
      markets.flatMap(m => {
        const dec = snapshot.reserves.get(m.borrowAsset.toLowerCase())?.decimals ?? 6;
        const size =
          m === loanMarket && notional && notional > 0n ? notional : REFERENCE_LOAN_TOKENS * 10n ** BigInt(dec);
        return m.options.map(o => ({ marketId: o.marketId, notional: size }));
      }),
    [markets, snapshot.reserves, loanMarket, notional],
  );
  const termRates = useTermRates(chainId, rateEntries);
  /** The chosen stablecoin's rate for a term; before a coin is picked, the lowest across coins ("from"). */
  const rateForDays = (days: number): { wad: bigint | undefined; from: boolean } => {
    const rateOf = (m: LoanMarket) => {
      const o = m.options.find(x => termDaysOf(x.swapTermSeconds) === days);
      return o ? termRates.get(o.marketId.toLowerCase()) : undefined;
    };
    if (loanMarket) return { wad: rateOf(loanMarket), from: false };
    const all = markets.map(rateOf).filter((r): r is bigint => r !== undefined);
    return { wad: all.length ? all.reduce((a, b) => (b < a ? b : a)) : undefined, from: markets.length > 1 };
  };
  const notionalTokens = notional !== undefined && decimals !== undefined ? Number(formatUnits(notional, decimals)) : 0;
  const newDebtUsd = notionalTokens * (borrowReserve?.priceUsd || 1);
  const hasLoanInput = Number(loanInput) > 0;
  // Finished (priced or known-invalid) for the amount on screen. Validity is checked separately so an amount over
  // the liquidity or under the minimum shows its error instead of an endless "…".
  const quoteSettled = hasLoanInput && loanInput === debouncedLoan && loanQuote.isComputed;

  // All-in fixed rate = swap rate + the protocol fee annualized over the term.
  const allInWad = useMemo(() => {
    if (quote.allInRateWad === undefined || quote.protocolFee === undefined || !notional || !option) return undefined;
    const feeWad = (quote.protocolFee * WAD * YEAR) / (notional * BigInt(option.swapTermSeconds));
    return quote.allInRateWad + feeWad;
  }, [quote.allInRateWad, quote.protocolFee, notional, option]);

  const variableApr = borrowReserve ? rayToApr(borrowReserve.variableBorrowRateRay) : undefined;
  const variableTermRate =
    variableApr !== undefined && option ? aprToTermRate(variableApr, option.swapTermSeconds) : undefined;

  // ── Collateral sizing ──────────────────────────────────────────────
  const collateralParams = collateralReserve
    ? {
        priceUsd: collateralReserve.priceUsd,
        ltvBps: collateralReserve.ltvBps,
        liquidationThresholdBps: collateralReserve.liquidationThresholdBps,
      }
    : undefined;
  const suggested =
    collateralParams && newDebtUsd > 0
      ? requiredCollateralTokens(account, newDebtUsd, collateralParams, preset.targetHf)
      : 0;
  const collateralInput =
    collateralOverride ?? (collateralOption ? ceilToDecimalsString(suggested, collateralOption.decimals) : "0");
  const collateralAmount = useMemo(() => {
    if (!collateralOption) return 0n;
    try {
      return parseUnits(collateralInput || "0", collateralOption.decimals);
    } catch {
      return 0n;
    }
  }, [collateralInput, collateralOption]);
  // What the user already has on Aave of this asset, counted as collateral — it falls with the same price.
  const existingCollateralTokens =
    collateralReserve?.user?.usageAsCollateralEnabled && collateralReserve.user.aTokenBalance > 0n
      ? Number(formatUnits(collateralReserve.user.aTokenBalance, collateralReserve.decimals))
      : 0;
  const after = collateralParams
    ? positionAfter(account, newDebtUsd, collateralParams, Number(collateralInput || "0"), existingCollateralTokens)
    : undefined;
  const minHealthFactorWad =
    after && Number.isFinite(after.healthFactor)
      ? BigInt(Math.floor(Math.max(1.01, Math.min(after.healthFactor, 50) * 0.97) * 1e4)) * 10n ** 14n
      : WAD;

  // ── Open ───────────────────────────────────────────────────────────
  const request =
    loanMarket && option && borrowReserve && notional && loanQuote.rateBound !== undefined && loanQuote.maxTotalIn
      ? {
          collateral:
            collateralOption && collateralAmount > 0n
              ? { option: collateralOption, amount: collateralAmount }
              : undefined,
          borrowAsset: loanMarket.borrowAsset,
          debtToken: borrowReserve.variableDebtToken,
          borrowAmount: notional,
          marketId: option.marketId as `0x${string}`,
          notional,
          rateBound: loanQuote.rateBound,
          maxTotalIn: loanQuote.maxTotalIn,
          minHealthFactorWad,
        }
      : undefined;
  const open = useOpenFixedRateLoan({
    chainId,
    request,
    analytics: { market: selectedMarketLabel },
  });

  // ── Blockers (first one wins; shown on the button) ─────────────────
  const blocker = (() => {
    if (!router) return "Launching soon on Ethereum";
    if (!loanMarket) return "Choose a stablecoin";
    if (!option) return "Choose a term";
    if (!user) return undefined;
    if (open.plan.unsupportedReason) return open.plan.unsupportedReason;
    if (snapshot.account && snapshot.account.eModeCategory > 0) return "Aave E-mode accounts aren't supported yet";
    if (borrowReserve && (!borrowReserve.borrowingEnabled || borrowReserve.isFrozen || borrowReserve.isPaused))
      return `Aave isn't lending ${symbol} right now`;
    if (!hasLoanInput) return "Enter a loan amount";
    if (!quoteSettled) return undefined; // loading
    if (borrowReserve && notional && (borrowHeadroom(borrowReserve) ?? notional) < notional)
      return `More than Aave can lend in ${symbol} right now`;
    if (quote.exceedsLiquidity) return "More than the fixed-rate liquidity available";
    if (quote.belowMinimum) return "Loan too small for this term";
    if (
      collateralReserve?.user &&
      collateralReserve.user.aTokenBalance > 0n &&
      !collateralReserve.user.usageAsCollateralEnabled
    )
      return `Enable your ${collateralOption?.symbol} as collateral on Aave first`;
    if (
      collateralReserve &&
      collateralAmount > 0n &&
      (supplyHeadroom(collateralReserve) ?? collateralAmount) < collateralAmount
    )
      return `Aave's ${collateralOption?.symbol} supply cap is reached`;
    if (after && after.healthFactor < MIN_SAFE_HF) return "Add more collateral";
    if (open.plan.insufficientBalance) return `Insufficient ${collateralOption?.symbol}`;
    if (!acknowledged) return "Confirm the terms above";
    return undefined;
  })();

  const busy = open.step !== "idle";
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);
  const ready = !blocker && quoteSettled && loanQuote.isReady && open.plan.isReady && !!request;
  const actionLabel = (() => {
    if (open.step === "approving") return "Approving in your wallet…";
    if (open.step === "signing") return "Sign in your wallet…";
    if (open.step === "submitting") return "Opening loan…";
    if (blocker) return blocker;
    if (open.plan.isSafe) return "Open fixed-rate loan (one Safe transaction)";
    if (open.plan.collateralPath === "approve") return `Approve ${collateralOption?.symbol} (one-time), then open`;
    if (open.plan.delegationPath === "tx") return "Authorize borrowing (one-time), then open";
    const signs =
      open.plan.delegationPath === "sign" ||
      open.plan.collateralPath === "permit" ||
      open.plan.collateralPath === "permit2";
    return signs ? "Sign & open fixed-rate loan" : "Open fixed-rate loan";
  })();

  // ── Success ────────────────────────────────────────────────────────
  const [success, setSuccess] = useState<SuccessRow[] | null>(null);
  const handleOpen = async () => {
    if (!ready || !user || !option || !loanMarket) return;
    const receipt = await open.execute();
    if (!receipt) return;
    const created = createdSwapFromReceipt({
      receipt,
      swapCoreAbi: (deployedContracts as any)[chainId]?.SwapCore?.abi,
      owner: user,
      chain: indexerChainName(targetNetwork),
    });
    if (created) addOptimisticSwap(created.optimistic);
    onOpened?.(created);
    const opened = parseEventLogs({
      abi: FIXED_RATE_LOAN_ROUTER_ABI,
      logs: receipt.logs,
      eventName: "FixedRateLoanOpened",
    })[0];
    const entry = created ? Number(created.args.entryTimestamp) : Math.floor(Date.now() / 1000);
    setSuccess([
      { label: "Fixed rate", value: formatPctWad(allInWad), valueClass: "text-primary font-bold" },
      { label: "You received", value: `${formatTokenAmount(opened?.args.loanOut, decimals)} ${symbol}` },
      { label: "Aave debt (fixed)", value: `${formatTokenAmount(notional, decimals)} ${symbol}` },
      { label: "Fixed until", value: formatDate(entry + option.swapTermSeconds) },
      {
        label: "Collateral supplied",
        value: collateralAmount > 0n ? `${collateralInput} ${collateralOption?.symbol}` : "Existing Aave collateral",
      },
    ]);
    setLoanInput("");
    setAcknowledged(false);
  };

  const fixedUntil = option ? formatDate(Math.floor(Date.now() / 1000) + option.swapTermSeconds) : "";
  const wadToPct = (wad: bigint | undefined) => (wad === undefined ? undefined : Number(wad) / 1e16);

  // ── Quote panel ────────────────────────────────────────────────────
  // Before an amount is entered, the term's own swap rate stands in as an indicative figure.
  const indicativeWad = termDays !== undefined && option ? rateForDays(termDays).wad : undefined;
  const exactRate = quoteSettled && allInWad !== undefined;
  // A term picked before the stablecoin shows the lowest rate across coins, marked "from".
  const fromWad = !loanMarket && termDays !== undefined ? rateForDays(termDays).wad : undefined;
  const headlineWad = exactRate ? allInWad : option ? indicativeWad : fromWad;
  const headline = headlineWad !== undefined ? formatPctWad(headlineWad) : undefined;
  // Fixed-rate interest over the term, in the loan's token: the all-in rate is a simple annual rate.
  const fixedInterest =
    exactRate && notional && option ? (notional * allInWad * BigInt(option.swapTermSeconds)) / (WAD * YEAR) : undefined;
  const termLabel = option ? formatSwapTerm(option.swapTermSeconds) : undefined;
  const liveTermList = mainTermDays.join(", ").replace(/, (\d+)$/, " or $1");

  // The risk disclosure: under "How it works" on the page, under the quote in the sheet.
  const disclosure = (
    <>
      Rates are quotes at the time shown and move until your transaction confirms. The fixed rate holds only inside the
      protected range, and your Aave position can be liquidated if your collateral&apos;s value falls. Aave and Kairos
      are separate protocols; see the risks for each before borrowing.
      {router && (
        <>
          {" "}
          The loan router contract is not audited;{" "}
          <a
            href={`${getBlockExplorerAddressLink(targetNetwork, router)}#code`}
            target="_blank"
            rel="noopener noreferrer"
            className="link"
          >
            view its verified code on Etherscan
          </a>
          .
        </>
      )}
    </>
  );

  return (
    <div>
      {/* Hero */}
      {!sheet && (
        <section className="container mx-auto px-4 pt-12 md:pt-16 pb-10 md:pb-14 max-w-3xl text-center">
          <h1 className={`${SERIF} text-5xl md:text-7xl leading-[1.02] tracking-tight`}>
            Fixed-rate loans on&nbsp;Aave.
          </h1>
          <p className="mt-6 text-lg md:text-xl text-base-content/65 max-w-xl mx-auto leading-relaxed">
            Borrow USDC or USDT against your crypto, at a rate that stays the same for the whole term.
          </p>
          <p className="mt-4 text-sm text-base-content/50">
            Already borrowing on Aave?{" "}
            <Link href="/fix-rate" className="link link-primary">
              Fix the rate on your loan
            </Link>
          </p>
        </section>
      )}

      {/* Configurator + quote */}
      <section className={sheet ? "" : "container mx-auto px-4 pb-20 max-w-6xl"}>
        {marketsLoading ? (
          <LoadingState />
        ) : markets.length === 0 ? (
          <EmptyState
            title="No fixed-rate Aave loans on this network"
            subtitle="Fixed-rate Aave loans are available on Ethereum mainnet."
          />
        ) : (
          <div
            className={
              sheet
                ? "grid gap-10 items-start"
                : "grid lg:grid-cols-[minmax(0,1fr)_24rem] xl:grid-cols-[minmax(0,1fr)_26rem] gap-12 lg:gap-16 items-start"
            }
          >
            <div className="flex flex-col gap-12">
              {/* Asset */}
              <div>
                <Question word="Borrow.">Which stablecoin?</Question>
                <div className="grid grid-cols-2 gap-3" role="radiogroup" aria-label="Stablecoin">
                  {markets.map(m => {
                    const reserve = snapshot.reserves.get(m.borrowAsset.toLowerCase());
                    const icon = TOKEN_IMAGES[m.symbol.toLowerCase()];
                    return (
                      <Tile
                        key={m.borrowAsset}
                        active={m.borrowAsset === loanMarket?.borrowAsset}
                        onClick={() => selectAsset(m.borrowAsset)}
                      >
                        <span className="flex items-center gap-3">
                          {icon && <Image src={icon} alt="" width={36} height={36} className="shrink-0" />}
                          <span>
                            <span className="block text-lg font-semibold leading-tight">{m.symbol || "…"}</span>
                            <span className="block text-sm text-base-content/55">{TOKEN_NAMES[m.symbol] ?? ""}</span>
                          </span>
                        </span>
                        {reserve && (
                          <span className="block text-xs text-base-content/50 mt-4">
                            Aave variable today{" "}
                            <span className="tabular-nums text-base-content/80">
                              {formatPct(aprToApy(rayToApr(reserve.variableBorrowRateRay)))}
                            </span>
                          </span>
                        )}
                      </Tile>
                    );
                  })}
                </div>
              </div>

              {/* Term — shown from the start: the rates are the reason to be here. */}
              <div>
                <Question word="Term.">How long should your rate stay fixed?</Question>
                {comingSoonDays !== undefined ? (
                  <div className="card bg-base-200 p-6 md:p-8" role="status">
                    <p className={`${SERIF} text-2xl md:text-3xl leading-snug`}>
                      {comingSoonLabel} terms are on the way.
                    </p>
                    <p className="mt-3 text-base-content/65 max-w-md">
                      We&apos;ve noted that you&apos;d like to fix {symbol || "your loan"} for {comingSoonLabel}. Today
                      you can fix it for {liveTermList} days.
                    </p>
                    <div>
                      <button type="button" className="btn btn-primary mt-6" onClick={backToTerms}>
                        Choose a shorter term
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div
                      className="grid grid-cols-2 md:grid-cols-4 gap-3"
                      role="radiogroup"
                      aria-label="Fixed-rate term"
                    >
                      {mainTermDays.map(days => {
                        const { wad, from } = rateForDays(days);
                        const offered = !loanMarket || liveDaysOf(loanMarket, days);
                        return (
                          <Tile
                            key={days}
                            active={termDays === days}
                            disabled={!offered}
                            onClick={() => selectTerm(days)}
                          >
                            <span className="block text-sm text-base-content/60">{days} days</span>
                            <span className={`${SERIF} block text-3xl leading-none mt-2 tabular-nums`}>
                              {from && wad !== undefined && (
                                <span className="text-base font-[family-name:var(--font-dm-sans)] text-base-content/50 mr-1">
                                  from
                                </span>
                              )}
                              {!offered ? "–" : wad !== undefined ? formatPctWad(wad) : "…"}
                            </span>
                            <span className="block text-xs text-base-content/50 mt-2">
                              {offered
                                ? `until ${formatDate(Math.floor(Date.now() / 1000) + days * 86_400)}`
                                : `not offered for ${symbol}`}
                            </span>
                          </Tile>
                        );
                      })}
                      <Tile
                        role="button"
                        active={showLonger || longTermSelected}
                        aria-expanded={showLonger}
                        onClick={() => setShowLonger(v => !v)}
                      >
                        <span className="block text-sm text-base-content/60">Longer</span>
                        <span className={`${SERIF} block text-3xl leading-none mt-2`}>6m – 2y</span>
                        <span className="block text-xs text-base-content/50 mt-2">coming soon</span>
                      </Tile>
                    </div>
                    {showLonger && (
                      <div className="mt-3 grid grid-cols-3 gap-3" role="radiogroup" aria-label="Longer term">
                        {LONGER_TERMS.map(t => (
                          <Tile
                            key={t.days}
                            active={termDays === t.days}
                            onClick={() => selectLongerTerm(t.days)}
                            className="text-center"
                          >
                            <span className="block font-semibold">{t.label}</span>
                            <span className="block text-xs text-base-content/50 mt-1">coming soon</span>
                          </Tile>
                        ))}
                      </div>
                    )}
                    {!loanMarket && (
                      <p className="mt-3 text-sm text-base-content/50">
                        Rates for a {Number(REFERENCE_LOAN_TOKENS).toLocaleString("en-US")} loan. Your exact rate
                        follows the amount you borrow.
                      </p>
                    )}
                  </>
                )}
              </div>

              {/* Amount */}
              {option && (
                <div>
                  <Question word="Amount.">How much do you need?</Question>
                  <div className="relative">
                    <LocaleNumberInput
                      placeholder="0"
                      className="input input-lg w-full h-16 text-2xl pr-20 tabular-nums font-[family-name:var(--font-dm-sans)]"
                      value={loanInput}
                      onValueChange={setLoanInput}
                      maxDecimals={decimals}
                      aria-label="Loan amount"
                      autoFocus={!sheet}
                    />
                    <span className="pointer-events-none absolute right-5 top-1/2 -translate-y-1/2 text-base-content/50">
                      {symbol}
                    </span>
                  </div>
                  {borrowReserve && (
                    <p className="mt-3 text-sm text-base-content/55">
                      Up to {formatTokenAmount(borrowHeadroom(borrowReserve), decimals, 0)} {symbol} available on Aave
                      right now.
                    </p>
                  )}
                </div>
              )}

              {/* Collateral */}
              {option && hasLoanInput && (
                <div>
                  <Question word="Collateral.">What will secure the loan?</Question>
                  <div className="grid grid-cols-3 sm:grid-cols-5 gap-3" role="radiogroup" aria-label="Collateral">
                    {offeredCollateral.map(o => {
                      const bal = walletBalanceOf(o);
                      return (
                        <Tile
                          key={o.symbol}
                          active={o.symbol === collateralOption?.symbol}
                          onClick={() => setCollateralSymbol(o.symbol)}
                          className="!p-3 md:!p-4"
                        >
                          <span className="block font-semibold">{o.symbol}</span>
                          <span className="block text-xs text-base-content/50 mt-1 tabular-nums">
                            {bal !== undefined ? formatTokenAmount(bal, o.decimals, 4) : "–"}
                          </span>
                        </Tile>
                      );
                    })}
                  </div>

                  <div className="mt-6 flex flex-wrap items-center gap-3">
                    <span className="text-sm text-base-content/60">Safety margin</span>
                    <div className="join" role="radiogroup" aria-label="Safety margin">
                      {RISK_PRESETS.map(p => (
                        <button
                          key={p.id}
                          type="button"
                          role="radio"
                          aria-checked={p.id === presetId}
                          className={`btn btn-sm join-item ${p.id === presetId ? "btn-neutral" : "btn-ghost bg-base-200"}`}
                          onClick={() => setPresetId(p.id)}
                        >
                          {p.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="relative mt-4">
                    <LocaleNumberInput
                      placeholder="0"
                      className="input w-full pr-20 tabular-nums font-[family-name:var(--font-dm-sans)]"
                      value={collateralInput}
                      onValueChange={v => setCollateralOverride(v)}
                      maxDecimals={collateralOption?.decimals}
                      aria-label="Collateral amount"
                    />
                    <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-base-content/50">
                      {collateralOption?.symbol}
                    </span>
                  </div>
                  {hasLoanInput && suggested === 0 && account.collateralUsd > 0 && (
                    <p className="mt-3 text-sm text-success">
                      The collateral you already have on Aave covers this loan at this safety margin.
                    </p>
                  )}
                  <dl className="mt-4">
                    {collateralReserve && (
                      <Fact
                        label="Collateral value"
                        value={formatUsd(Number(collateralInput || "0") * collateralReserve.priceUsd)}
                      />
                    )}
                    <Fact
                      label="Health factor after"
                      value={formatHealthFactor(after?.healthFactor)}
                      valueClass={healthFactorClass(after?.healthFactor)}
                      tip="Aave liquidates collateral when the health factor falls below 1. Higher is safer."
                    />
                    {after?.liquidationPriceUsd !== undefined && (
                      <Fact
                        label={`${collateralOption?.symbol} liquidation price`}
                        value={formatUsd(after.liquidationPriceUsd)}
                      />
                    )}
                  </dl>
                </div>
              )}
            </div>

            {/* Quote */}
            <aside className={sheet ? "" : "lg:sticky lg:top-24"} aria-live="polite">
              <div className="card bg-base-200 p-6 md:p-8">
                <p className="text-sm text-base-content/60">
                  {exactRate
                    ? "Your fixed rate"
                    : option
                      ? "Fixed rate, indicative"
                      : fromWad !== undefined
                        ? `Fixed for ${termDays} days, from`
                        : "Your fixed rate"}
                </p>
                <p className={`${SERIF} text-7xl md:text-8xl leading-none tracking-tight mt-3 tabular-nums`}>
                  {headline ?? <span className="text-base-content/20">—</span>}
                </p>
                {variableTermRate !== undefined && option && (
                  <p className="mt-4 text-sm text-base-content/60">
                    Aave variable today <span className="tabular-nums text-warning">{formatPct(variableTermRate)}</span>
                  </p>
                )}

                <p className="mt-6 text-base leading-relaxed text-base-content/80">
                  {!loanMarket
                    ? termDays !== undefined
                      ? `Choose ${markets.map(m => m.symbol).join(" or ")} to fix it for ${termDays} days.`
                      : "Choose a stablecoin and a term to see your rate."
                    : !option
                      ? `Choose how long to fix your ${symbol} rate.`
                      : !hasLoanInput
                        ? `Enter an amount for your exact rate. It includes every fee, fixed for ${termLabel}.`
                        : fixedInterest !== undefined
                          ? `Interest on your loan is fixed until ${fixedUntil}: about ${formatTokenAmount(fixedInterest, decimals, 2)} ${symbol} for ${termLabel}.`
                          : "Pricing your loan…"}
                </p>

                {option && hasLoanInput && (
                  <>
                    <dl className="mt-6">
                      <Fact
                        label="You receive, at least"
                        value={
                          quoteSettled && notional && loanQuote.maxTotalIn
                            ? `${formatTokenAmount(notional - loanQuote.maxTotalIn, decimals)} ${symbol}`
                            : "…"
                        }
                      />
                      <Fact
                        label="Aave debt, all fixed"
                        value={quoteSettled ? `${formatTokenAmount(notional, decimals)} ${symbol}` : "…"}
                        tip="The loan plus the swap's upfront cost. The swap's notional equals this debt, so all of it is at the fixed rate."
                      />
                      <Fact
                        label="Swap cost, added to the loan"
                        value={quoteSettled ? `${formatTokenAmount(loanQuote.upfrontCost, decimals)} ${symbol}` : "…"}
                        tip="Swap collateral, a refundable liquidation bounty and the protocol fee. The collateral (plus or minus the rate difference) comes back to your wallet when the swap settles."
                      />
                      <Fact label="Fixed until" value={fixedUntil} />
                    </dl>
                    {quoteSettled && (
                      <div className="mt-4">
                        <ProtectionBand band={loanQuote.band} tokenSymbol={symbol} />
                      </div>
                    )}
                    {quoteSettled && quote.exceedsLiquidity && (
                      <div className="alert alert-error mt-4 text-sm">
                        <span>
                          Only about {formatTokenAmount(quote.availableLiquidity ?? undefined, decimals)} {symbol} can
                          be fixed for {termLabel} right now. Try a smaller amount or another term.
                        </span>
                      </div>
                    )}
                    {quoteSettled && quote.belowMinimum && (
                      <div className="alert alert-error mt-4 text-sm">
                        <span>
                          A {termLabel} term needs a loan of at least about{" "}
                          {formatTokenAmount(quote.minNotionalRequired ?? undefined, decimals, 0)} {symbol}.
                        </span>
                      </div>
                    )}

                    <label className="mt-6 flex items-start gap-3 cursor-pointer">
                      <input
                        type="checkbox"
                        className="checkbox checkbox-primary checkbox-sm mt-0.5"
                        checked={acknowledged}
                        onChange={e => setAcknowledged(e.target.checked)}
                      />
                      <span className="text-xs leading-relaxed text-base-content/65">
                        My rate is fixed until {fixedUntil} while Aave&apos;s {symbol} rate averages inside the
                        protected range. After {fixedUntil}, or if the swap closes early, my Aave loan continues at the
                        variable rate. I can lock it again from my Portfolio.
                      </span>
                    </label>
                  </>
                )}

                <div className="mt-6">
                  <ConnectGate className="w-full">
                    {() => (
                      <button className="btn btn-primary btn-lg w-full" onClick={handleOpen} disabled={!ready || busy}>
                        {busy && <span className="loading loading-spinner loading-sm" />}
                        {actionLabel}
                      </button>
                    )}
                  </ConnectGate>
                </div>
                <p className="mt-4 text-xs text-center text-base-content/50 leading-relaxed">
                  One transaction. Your loan and collateral stay on Aave, in your name
                  {open.plan.collateralPath === "approve" ? "; this token needs a one-time approval first" : ""}.
                </p>
              </div>
            </aside>
          </div>
        )}
      </section>

      {sheet && <p className="mt-8 text-xs text-base-content/50 leading-relaxed">{disclosure}</p>}

      {/* How it works */}
      {!sheet && (
        <section className="border-t border-base-300">
          <div className="container mx-auto px-4 py-20 max-w-6xl">
            <h2 className={`${SERIF} text-4xl md:text-5xl tracking-tight max-w-xl`}>What happens when you sign.</h2>
            <ol className="mt-12 grid md:grid-cols-4 gap-10 md:gap-8">
              {[
                [
                  "Collateral goes in",
                  `Your ${collateralOption?.symbol ?? "collateral"} is supplied to Aave in your name.`,
                ],
                ["The loan comes out", `Aave lends you ${symbol || "the stablecoin"} at its variable rate.`],
                [
                  "The rate is locked",
                  "Part of the loan buys a Kairos swap that pays Aave's variable rate while you pay fixed.",
                ],
                ["The term ends", "The swap settles to your wallet. Your Aave loan carries on at the variable rate."],
              ].map(([title, body], i) => (
                <li key={title}>
                  <span className={`${SERIF} text-5xl text-primary leading-none`}>{i + 1}</span>
                  <h3 className="font-semibold text-lg mt-4 font-[family-name:var(--font-dm-sans)] tracking-normal">
                    {title}
                  </h3>
                  <p className="text-sm text-base-content/65 mt-2 leading-relaxed">{body}</p>
                </li>
              ))}
            </ol>
            <p className="mt-16 text-xs text-base-content/50 max-w-3xl leading-relaxed">{disclosure}</p>
          </div>
        </section>
      )}

      {!sheet && (
        <FixRateStressTest
          amount={Number(loanInput)}
          tokenSymbol={symbol}
          variablePct={variableTermRate !== undefined ? variableTermRate * 100 : undefined}
          fixedPct={quoteSettled ? wadToPct(allInWad) : undefined}
          termSeconds={option?.swapTermSeconds}
          termLabel={termLabel}
          capPct={quoteSettled ? wadToPct(loanQuote.band?.capWad) : undefined}
          floorPct={quoteSettled ? wadToPct(loanQuote.band?.floorWad) : undefined}
          feeIncluded
        />
      )}

      <FixRateSuccessModal
        open={!!success}
        onClose={() => setSuccess(null)}
        summary={null}
        rows={success ?? undefined}
        title="Fixed-rate loan open"
        subtitle="Your Aave loan and its rate lock are live."
        portfolioHref="/portfolio?view=loans"
      />
    </div>
  );
};
