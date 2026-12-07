import React, { useMemo, useRef, useState } from "react";
import { formatUnits, maxUint256, parseUnits } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { ChevronRightIcon } from "@heroicons/react/24/outline";
import { ConnectGate } from "~~/components/ConnectGate";
import { InfoTip } from "~~/components/InfoTip";
import { LocaleNumberInput } from "~~/components/ui/LocaleNumberInput";
import deployedContracts from "~~/contracts/deployedContracts";
import { useScaffoldReadContract, useScaffoldWriteContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useSwaps, useVestingReserveEvents } from "~~/hooks/useIndexer";
import { fx } from "~~/services/fx/fx";
import { currentThemeName } from "~~/styles/theme";
import { marketLabel } from "~~/utils/analytics";
import { useMarketSupplyPaused } from "~~/utils/marketSupplyPause";
import { MARKET_TOUR } from "~~/utils/onboarding/marketFirstSwap";
import { tourAnchor } from "~~/utils/onboarding/types";
import { getParsedError, indexerChainName, notification } from "~~/utils/scaffold-eth";
import {
  MarketData,
  isPoolWiped,
  useAllowanceGate,
  useLpVestingClaim,
  useMarketPoolState,
  usePoolMetrics,
  usePoolSharePrice,
  usePreviewSupply,
  usePreviewWithdraw,
  useSupplyCollateral,
  useTokenDecimals,
  useTokenSymbol,
  useWalletBalance,
  useWithdrawCollateral,
} from "~~/utils/swapMarkets";

const WAD = 10n ** 18n;
// makePayment is gas-heavy (oracle reads + bucket math + transfer); 10 per tx fits
// comfortably under Base's block gas limit. Matches portfolio's LP-tab settle batching.
const SETTLE_BATCH_SIZE = 100;

type Mode = "supply" | "withdraw";

const formatBalance = (raw: bigint | undefined, decimals: number | undefined) => {
  if (raw === undefined || decimals === undefined) return "--";
  try {
    const formatted = Number(formatUnits(raw, decimals));
    return formatted.toLocaleString("en-US", { maximumFractionDigits: 6 });
  } catch {
    return "--";
  }
};

const SupplyLiquidityWidget: React.FC<{
  market: MarketData;
  marketId: string;
  // Defaults preserve the market-page right-column behavior. Portfolio renders this widget
  // inside an in-flow grid where stickiness looks broken, and wants a more action-y title.
  title?: string;
  sticky?: boolean;
}> = ({ market, marketId, title = "Supply Liquidity", sticky = true }) => {
  const { address: connectedAddress } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const theme = currentThemeName;
  const chainId = Number(targetNetwork.id);
  const swapCoreAddress = (deployedContracts as any)[String(chainId)]?.SwapCore?.address as `0x${string}` | undefined;

  const tokenAddress = market.swapToken as `0x${string}` | undefined;
  const { data: rawDecimals } = useTokenDecimals(tokenAddress as string, chainId);
  const decimals = useMemo<number | undefined>(() => {
    if (rawDecimals === undefined || rawDecimals === null) return undefined;
    const d = Array.isArray(rawDecimals) ? rawDecimals[0] : rawDecimals;
    return typeof d === "bigint" ? Number(d) : Number(d);
  }, [rawDecimals]);

  const { symbol: tokenSymbol } = useTokenSymbol(tokenAddress);
  const analyticsMarket = marketLabel(tokenSymbol, market.swapTerm, market.rateType);

  // Read LP position state directly. getLpShares is a raw storage read (always reflects
  // what was credited on supplyCollateral); getLpValue applies MTM share-price math which
  // can hit edge cases. Display shares as the source of truth, value as supplemental info.
  const lpReadEnabled = !!connectedAddress && !!marketId;
  const { data: lpSharesRaw, refetch: refetchLpShares } = useScaffoldReadContract({
    contractName: "SwapCore",
    functionName: "getLpShares",
    args: [marketId as `0x${string}`, (connectedAddress as `0x${string}`) ?? undefined],
    query: { enabled: lpReadEnabled },
  });
  const { data: lpValueRaw, refetch: refetchLpValue } = useScaffoldReadContract({
    contractName: "SwapCore",
    functionName: "getLpValue",
    args: [marketId as `0x${string}`, (connectedAddress as `0x${string}`) ?? undefined],
    query: { enabled: lpReadEnabled },
  });
  const lpShares = lpSharesRaw as bigint | undefined;
  const lpValue = lpValueRaw as bigint | undefined;

  // Profit-vest state for this LP/market. Returns (entryPrice, vestEndTimestamp, capActive);
  // capActive is computed on-chain (vest window active AND current sharePrice > entryPrice).
  // (functionName cast: getLpVestState lands in the typed ABI on the next deploy regen.)
  const { data: vestStateRaw, refetch: refetchVestState } = useScaffoldReadContract({
    contractName: "Views",
    functionName: "getLpVestState" as any,
    args: [marketId as `0x${string}`, (connectedAddress as `0x${string}`) ?? undefined] as any,
    query: { enabled: lpReadEnabled },
  } as any);
  const vestEntryPrice = (vestStateRaw as any)?.[0] as bigint | undefined;
  const vestEndTimestamp = (vestStateRaw as any)?.[1] as bigint | undefined;
  const capActive = Boolean((vestStateRaw as any)?.[2]);
  // Time left until the vest window ends, as "Xh Ym" (or "Ym" under an hour). Computed inline
  // (not memoized) so it re-derives off the wall clock on every render — fine for an hours-scale
  // countdown without a per-second ticker; memoizing on vestEndTimestamp would freeze it.
  const vestRemainingLabel = (() => {
    if (vestEndTimestamp === undefined || vestEndTimestamp === 0n) return null;
    const remainingSec = Number(vestEndTimestamp) - Math.floor(Date.now() / 1000);
    if (remainingSec <= 0) return null;
    const hours = Math.floor(remainingSec / 3600);
    const minutes = Math.floor((remainingSec % 3600) / 60);
    return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
  })();

  const { data: walletBalanceRaw, refetch: refetchWalletBalance } = useWalletBalance(
    tokenAddress as string,
    connectedAddress || "",
    chainId,
  );
  const walletBalance = (Array.isArray(walletBalanceRaw) ? walletBalanceRaw[0] : walletBalanceRaw) as
    | bigint
    | undefined;

  // Share price for the pool — WAD-scaled (1e18 = 1:1 with collateral). Used to preview
  // shares minted on supply / shares burned on withdraw.
  const { data: sharePriceRaw, refetch: refetchSharePrice } = usePoolSharePrice(marketId);
  const sharePrice = sharePriceRaw as bigint | undefined;

  // Raw pool metrics [totalShares, totalCollateral, lockedCollateral] for the wiped-pool guard.
  // A "wiped" pool has been drained to ~zero collateral by adverse settlement while LP shares
  // remain outstanding and un-burned. SwapCore would price a fresh deposit at the MIN_SHARE_PRICE
  // floor, so the new collateral is immediately shared with those worthless dead shares — the
  // depositor is diluted on the spot. Block supply in that state (mirrors the on-chain refusal in
  // KairosMarketAdapter.allocate()). Withdraw is unaffected.
  const { data: poolMetricsRaw, refetch: refetchPoolMetrics } = usePoolMetrics(marketId);
  const poolWiped = useMemo(() => {
    const arr = poolMetricsRaw as readonly bigint[] | undefined;
    if (!arr || arr.length < 2) return false;
    return isPoolWiped(arr[0], arr[1]);
  }, [poolMetricsRaw]);

  // Views v2 pool payload: mint/burn/fair prices + lpOpsBlocked. Undefined until the new
  // lens is deployed on this chain, or while the reference oracle is reverting — every
  // consumer below carries a fallback for that case.
  const { poolState, refetch: refetchPoolState } = useMarketPoolState(marketId);

  // This LP's pro-rata claim on any still-vesting settlement reserve (0n when none).
  const { vestingClaim, refetch: refetchVestingClaim } = useLpVestingClaim(marketId, connectedAddress);

  // Drip horizon for the E419 countdown. The window lives only in the indexer's
  // vestingReserveEvent rows (on-chain exposes just the decayed scalar).
  const { currentDripEnd } = useVestingReserveEvents(marketId, indexerChainName(targetNetwork));

  const [mode, setMode] = useState<Mode>("supply");
  const [amount, setAmount] = useState("");
  // Forfeit acknowledgement — required before withdrawing while the profit cap binds.
  const [forfeitAck, setForfeitAck] = useState(false);
  // Slippage tolerance (bps) between the on-chain preview and execution, default-on at
  // 50 bps (Advanced exposes it; blank/0 turns protection off). What it guards per flow:
  //   supply           → minSharesOut     (mint price moved up → fewer shares)
  //   full withdraw    → minCollateralOut (burn price moved down → less collateral)
  //   partial withdraw → maxSharesToRedeem: the token-out is pinned to `amount`, so an
  //                      adverse move burns MORE shares — only the share cap catches
  //                      that (reverts E418).
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [slippageBps, setSlippageBps] = useState("50");
  // Integer-only bps input: strip a decimal tail (so "12.5" doesn't become "125") and any
  // non-digits (a typed "-" would otherwise collapse into the "off" sentinel below).
  const sanitizeBps = (v: string) => v.split(".")[0].replace(/[^0-9]/g, "");

  const requiredAmount = useMemo(() => {
    if (!amount || decimals === undefined) return undefined;
    try {
      return parseUnits(amount, decimals);
    } catch {
      return undefined;
    }
  }, [amount, decimals]);

  // Whether this withdraw will redeem the full position. lpValue (getLpValue) is already
  // cap-aware, so this matches withdrawCollateral's own full-exit auto-detect.
  const isFullWithdraw =
    mode === "withdraw" &&
    requiredAmount !== undefined &&
    lpValue !== undefined &&
    lpValue > 0n &&
    requiredAmount >= lpValue;

  // On-chain previews (Views lens) — the authoritative supply/withdraw math, replacing
  // the old client-side share-price replication. The withdraw preview receives exactly
  // the amount arg the tx will send (max sentinel on a full exit), so preview matches
  // execution when they land on the same state. Preview reverts are state signals
  // (E413-E419 etc.) surfaced as errorCode.
  const {
    sharesOut: previewSharesOut,
    errorCode: supplyPreviewCode,
    error: supplyPreviewError,
    refetch: refetchSupplyPreview,
  } = usePreviewSupply(marketId, mode === "supply" ? requiredAmount : undefined);
  const {
    sharesBurned: previewSharesBurned,
    amountOut: previewAmountOut,
    errorCode: withdrawPreviewCode,
    error: withdrawPreviewError,
    refetch: refetchWithdrawPreview,
  } = usePreviewWithdraw(
    marketId,
    connectedAddress,
    mode === "withdraw" ? (isFullWithdraw ? maxUint256 : requiredAmount) : undefined,
  );

  const sharesPreview = mode === "supply" ? previewSharesOut : previewSharesBurned;
  const previewError = mode === "supply" ? supplyPreviewError : withdrawPreviewError;
  const previewErrorCode = mode === "supply" ? supplyPreviewCode : withdrawPreviewCode;
  // Errored without a recognized state code: the lens on this chain predates the preview
  // functions, or the RPC/oracle failed. Distinct from a coded revert, which is a real
  // contract state the UI explains.
  const previewUnavailable = !!previewError && !previewErrorCode;
  // E415 (expired-unsettled swap at the queue head) is the one preview revert that must
  // NOT block submission: the handlers auto-settle the queue first and re-preview before
  // submitting, which is the whole point of the settle-then-act flow.
  const previewBlockedBySettle = previewErrorCode === "E415";
  // Otherwise submission requires a resolved preview — it is the only source of the
  // slippage args below, and a revert-coded preview means the tx would revert with the
  // same code anyway.
  const previewNotReady =
    requiredAmount !== undefined && requiredAmount > 0n && sharesPreview === undefined && !previewBlockedBySettle;
  const previewPending = previewNotReady && !previewError;
  // Deposits are blocked in the floor-priced ("wiped") state. The client-side metric guard
  // works on old lenses and while the oracle reverts; the preview's E414 is the on-chain
  // signal for the same state.
  const depositsBlocked = poolWiped || supplyPreviewCode === "E414";
  // App-level pause (utils/marketSupplyPause): the widget collapses to its title, the tabs
  // (Withdraw disabled, so Supply is the only reachable mode) and a notice. No form renders.
  const supplyPaused = useMarketSupplyPaused(marketId);

  // Resolved tolerance in WAD (1 bps = 1e14), or null when protection is off (blank/0 bps).
  // Clamped to 10000 bps: above WAD the min-out derivations would go negative and fail
  // uint256 encoding; at exactly 100% they derive to 0n, the contract's protection-off sentinel.
  const slippageWad = useMemo<bigint | null>(() => {
    const bps = Math.min(parseInt(slippageBps, 10), 10_000);
    if (!Number.isFinite(bps) || bps <= 0) return null;
    return BigInt(bps) * 10n ** 14n;
  }, [slippageBps]);

  // Slippage-arg derivation, shared by the render-time memos below and the submit-time
  // re-preview path in the handlers (post-settle previews price on fresh state).
  // supplyCollateral's minSharesOut (0n = off): the previewed mint deflated by the tolerance.
  const deriveMinSharesOut = (sharesOut: bigint | undefined): bigint =>
    slippageWad === null || sharesOut === undefined || sharesOut === 0n ? 0n : (sharesOut * (WAD - slippageWad)) / WAD;
  // withdrawCollateral's minCollateralOut (0n = off) — full exits only: a partial's
  // token-out is pinned to `amount`, so there is nothing for a floor to protect.
  const deriveMinCollateralOut = (amountOut: bigint | undefined): bigint =>
    slippageWad === null || !isFullWithdraw || amountOut === undefined || amountOut === 0n
      ? 0n
      : (amountOut * (WAD - slippageWad)) / WAD;
  // withdrawCollateral's maxSharesToRedeem (0n = off) — partials only. Inflate the previewed
  // burn by the tolerance so a within-tolerance price move doesn't spuriously revert (E418).
  const deriveMaxSharesToRedeem = (sharesBurned: bigint | undefined): bigint =>
    slippageWad === null || isFullWithdraw || sharesBurned === undefined || sharesBurned === 0n
      ? 0n
      : (sharesBurned * (WAD + slippageWad)) / WAD;

  const minSharesOutArg = deriveMinSharesOut(previewSharesOut);
  const minCollateralOutArg = deriveMinCollateralOut(previewAmountOut);
  const maxSharesToRedeemArg = deriveMaxSharesToRedeem(previewSharesBurned);

  const { requiresApproval, approveMax, isApproving } = useAllowanceGate(
    tokenAddress,
    (connectedAddress as `0x${string}`) || undefined,
    swapCoreAddress,
    chainId,
    mode === "supply" ? requiredAmount : undefined,
    { product: "earn", market: analyticsMarket },
  );

  const { writeContractAsync: supplyAsync, isMining: isSupplying } = useSupplyCollateral();
  const { writeContractAsync: withdrawAsync, isMining: isWithdrawing } = useWithdrawCollateral();

  // Auto-settle gating: both supplyCollateral and withdrawCollateral call _revertIfExpiredUnsettled
  // (SwapCore E415). We pull this market's open swaps from the indexer, filter to expired ones
  // at click time using a live block timestamp, and run makePayment batches before the LP action.
  const { data: openSwapsData, refetch: refetchOpenSwaps } = useSwaps({
    chain: indexerChainName(targetNetwork),
    status: "open",
    marketId,
  });
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const { writeContractAsync: makePaymentAsync } = useScaffoldWriteContract({ contractName: "SwapCore" });
  const [settleProgress, setSettleProgress] = useState<{ done: number; total: number } | null>(null);
  // Synchronous submit lock for the supply/withdraw handlers. The settle pre-step below runs
  // several RPC round-trips before the write hook's own lock engages, and during that window
  // `isBusy` read false — a second click ran a second settle + supply, and the amount/MAX
  // controls stayed editable, so the args captured at click time could drift from the screen.
  const submitLock = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const acquireSubmitLock = () => {
    if (submitLock.current) return false;
    submitLock.current = true;
    setIsSubmitting(true);
    return true;
  };
  const releaseSubmitLock = () => {
    submitLock.current = false;
    setIsSubmitting(false);
  };

  // The settle receipt is confirmed on whichever node answered the receipt poll; the preview /
  // simulate reads that follow may hit a different upstream (proxy vs. fallback) trailing it by a
  // block or two. Previewing against that stale view reproduces the very E415 the settle just
  // cleared — "reverted" straight after a successful settle. Bounded: a node that never catches
  // up just falls through to whatever the real call says.
  const waitForBlock = async (target: bigint | undefined) => {
    if (!publicClient || target === undefined) return;
    for (let i = 0; i < 10; i++) {
      try {
        if ((await publicClient.getBlockNumber({ cacheTime: 0 })) >= target) return;
      } catch {
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 1_000));
    }
  };

  // For withdraw MAX, prefer lpValue (current MTM position) but fall back to lpShares
  // if value is unavailable or zero — shares is a direct storage read so it always
  // reflects what was actually credited on supply.
  const withdrawableAmount = lpValue && lpValue > 0n ? lpValue : lpShares;

  const handleMax = () => {
    if (decimals === undefined) return;
    const source = mode === "supply" ? walletBalance : withdrawableAmount;
    if (source === undefined) return;
    setAmount(formatUnits(source, decimals));
  };

  // Fetch current block time and settle any expired swaps in this market.
  // Returns "clean" (nothing to settle) or "settled" (payments ran — previews must be re-derived)
  // if the LP action should proceed; "queued" when a settlement is a Safe proposal still waiting
  // on other owners (nothing executed, so the LP action would revert E415 — caller bails, the
  // transactor's toast already explained); false if settle failed (caller bails).
  const settleExpiredIfAny = async (): Promise<"clean" | "settled" | "queued" | false> => {
    if (!publicClient) return "clean";
    // On-chain detection first: viewMarketPoolState.lpOpsBlocked is the same check the
    // E415 revert performs (expired-unsettled swap at the expiry-queue head), with none
    // of the indexer's lag. A fresh false → skip the sweep entirely. On error (old lens,
    // RPC blip) fall through to the indexer heuristic below.
    try {
      const freshState = await refetchPoolState();
      if (freshState.data && freshState.data.lpOpsBlocked === false) return "clean";
    } catch {
      // fall through
    }
    // Refetch open swaps inline — closure-captured `openSwapsData` can be stale, and
    // the supply/withdraw will revert E415 if any expired-unsettled swap slips through.
    // Doesn't close the indexer-lag gap (chain ahead of indexer), but eliminates the
    // larger cache-staleness gap.
    const fresh = await refetchOpenSwaps();
    const items = fresh?.items ?? openSwapsData?.items;
    if (!items) return "clean";
    let currentTs: number;
    try {
      const block = await publicClient.getBlock();
      currentTs = Number(block.timestamp);
    } catch {
      return "clean"; // Can't determine — let the LP call revert with the real error if blocked.
    }
    const expiredIds = items.filter(s => Number(s.entryTimestamp) + Number(s.swapTerm) <= currentTs).map(s => s.swapId);
    if (expiredIds.length === 0) return "clean";

    setSettleProgress({ done: 0, total: expiredIds.length });
    try {
      let settledBlock: bigint | undefined;
      for (let i = 0; i < expiredIds.length; i += SETTLE_BATCH_SIZE) {
        const batch = expiredIds.slice(i, i + SETTLE_BATCH_SIZE);
        const hash = await makePaymentAsync(
          {
            functionName: "makePayment",
            args: [batch as `0x${string}`[]] as any,
          },
          {
            onBlockConfirmation: receipt => void (settledBlock = receipt.blockNumber),
            analytics: { product: "earn", action: "settle", market: analyticsMarket },
          },
        );
        if (!hash) return "queued";
        setSettleProgress({
          done: Math.min(i + SETTLE_BATCH_SIZE, expiredIds.length),
          total: expiredIds.length,
        });
      }
      await waitForBlock(settledBlock);
      await refetchOpenSwaps();
      return "settled";
    } catch (e) {
      console.error("Settle expired failed", e);
      notification.error(`Settle expired swaps failed: ${getParsedError(e)}`);
      return false;
    } finally {
      setSettleProgress(null);
    }
  };

  // Refresh every read behind the position panel as soon as a supply/withdraw confirms.
  // The block-watcher only invalidates these on its next poll (scaffold.config
  // pollingInterval, 30s on live chains), so without this the new shares/balances
  // look stuck until a page refresh. allSettled: a failed refetch just leaves that
  // read to the next poll.
  const refreshPositionReads = () =>
    Promise.allSettled([
      refetchLpShares(),
      refetchLpValue(),
      refetchVestState(),
      refetchWalletBalance(),
      refetchSharePrice(),
      refetchPoolMetrics(),
      refetchPoolState(),
      refetchVestingClaim(),
    ]);

  const handleSupply = async () => {
    if (!marketId || !connectedAddress || requiredAmount === undefined) return;
    // Refuse deposits into a wiped pool — they would be diluted by outstanding dead shares.
    if (depositsBlocked || supplyPaused) return;
    // Never submit without a resolved preview: minSharesOut comes from it, and submitting
    // 0n would silently drop the protection. (E415-blocked previews pass — resolved below.)
    if (previewNotReady) return;
    if (!acquireSubmitLock()) return;
    try {
      const settled = await settleExpiredIfAny();
      if (!settled || settled === "queued") return;
      // Re-preview on the post-settle state whenever a settle actually ran — its payments move
      // the share price the cached preview saw — and when the preview was E415-blocked (the
      // settle just cleared it), so the slippage arg prices what the tx will actually see.
      let minSharesOut = minSharesOutArg;
      if (settled === "settled" || previewSharesOut === undefined) {
        const fresh = await refetchSupplyPreview();
        const sharesOut = fresh.data?.[0];
        if (sharesOut === undefined) {
          notification.error("Deposit preview unavailable after settling expired swaps — please try again.");
          return;
        }
        minSharesOut = deriveMinSharesOut(sharesOut);
      }
      try {
        const hash = await supplyAsync(
          {
            functionName: "supplyCollateral",
            args: [marketId as `0x${string}`, requiredAmount, connectedAddress as `0x${string}`, minSharesOut] as any,
          },
          { analytics: { product: "earn", action: "lp_supply", market: analyticsMarket } },
        );
        // No hash: queued in the Safe behind other owners (the transactor's toast explained) —
        // nothing executed, so keep the amount and leave the position reads as they are.
        if (!hash) return;
        fx.celebrate("lpSupplied");
        setAmount("");
        await refreshPositionReads();
      } catch (e) {
        console.error("Supply failed", e);
        notification.error(`Supply failed: ${getParsedError(e)}`);
      }
    } finally {
      releaseSubmitLock();
    }
  };

  const handleWithdraw = async () => {
    if (supplyPaused) return;
    if (!marketId || !connectedAddress || requiredAmount === undefined) return;
    // Never submit without a resolved preview: both slippage args derive from it, and
    // submitting 0n would silently drop the protection. (E415-blocked previews pass —
    // resolved below.)
    if (previewNotReady) return;
    if (!acquireSubmitLock()) return;
    try {
      await submitWithdraw();
    } finally {
      releaseSubmitLock();
    }
  };

  const submitWithdraw = async () => {
    if (!marketId || !connectedAddress || requiredAmount === undefined) return;
    const settled = await settleExpiredIfAny();
    if (!settled || settled === "queued") return;
    // Re-preview on the post-settle state whenever a settle actually ran — its payments move
    // the share price the cached preview saw — and when the preview was E415-blocked (the
    // settle just cleared it), so the slippage args price what the tx will actually see.
    let minCollateralOut = minCollateralOutArg;
    let maxSharesToRedeem = maxSharesToRedeemArg;
    if (settled === "settled" || previewSharesBurned === undefined) {
      const fresh = await refetchWithdrawPreview();
      const freshData = fresh.data;
      if (!freshData) {
        notification.error("Withdrawal preview unavailable after settling expired swaps — please try again.");
        return;
      }
      minCollateralOut = deriveMinCollateralOut(freshData[1]);
      maxSharesToRedeem = deriveMaxSharesToRedeem(freshData[0]);
    }
    // On a full withdrawal (MAX), send the contract's max sentinel instead of the numeric
    // amount. type(uint256).max redeems ALL shares unconditionally — no off-chain value to go
    // stale into a dust-leaving partial if the share price moves between read and execution.
    // Otherwise send the exact amount for a partial. 5th arg is minCollateralOut (full exits;
    // 0n on partials, whose token-out is pinned); 6th is maxSharesToRedeem (partials; 0n on
    // full exits, which redeem everything regardless of price).
    const withdrawAmountArg = isFullWithdraw ? maxUint256 : requiredAmount;
    try {
      const hash = await withdrawAsync(
        {
          functionName: "withdrawCollateral",
          args: [
            marketId as `0x${string}`,
            withdrawAmountArg,
            connectedAddress as `0x${string}`,
            connectedAddress as `0x${string}`,
            minCollateralOut,
            maxSharesToRedeem,
          ] as any,
        },
        { analytics: { product: "earn", action: "lp_withdraw", market: analyticsMarket } },
      );
      // No hash: queued in the Safe behind other owners — nothing executed yet.
      if (!hash) return;
      setAmount("");
      setForfeitAck(false);
      await refreshPositionReads();
    } catch (e) {
      console.error("Withdraw failed", e);
      notification.error(`Withdraw failed: ${getParsedError(e)}`);
    }
  };

  const handleApprove = async () => {
    if (!tokenAddress || !swapCoreAddress) return;
    try {
      await approveMax();
    } catch (e) {
      console.error("Approve failed", e);
      notification.error(`Approval failed: ${getParsedError(e)}`);
    }
  };

  const symbolDisplay = tokenSymbol ?? "TOKEN";
  // LP shares are denominated in the collateral token's decimals, not 18: the first deposit mints
  // shares 1:1 with collateral at sharePrice = WAD (SwapCore.supplyCollateral), so every share
  // quantity here (lpShares, sharesPreview, maxSharesToRedeemArg) formats with `decimals`.
  const sharesDisplay = formatBalance(lpShares, decimals);
  // Headline = mark-to-market worth at the price a share actually fetches on exit (the burn
  // price), computed client-side because getLpValue is cap-aware: while a profit-vest window
  // is active it returns the entry-price-capped value, not live MTM. Falls back to the fair
  // midpoint when the burn price isn't readable (old lens / oracle revert).
  const markPrice = poolState?.burnPrice ?? sharePrice;
  const mtmValue = lpShares !== undefined && markPrice !== undefined ? (lpShares * markPrice) / WAD : undefined;
  const mtmDisplay = formatBalance(mtmValue, decimals);
  const withdrawableDisplay = formatBalance(lpValue, decimals);
  // Unvested amount = MTM − withdrawable (the locked profit above your entry price while the
  // vest cap binds). Only meaningful when capActive.
  const unvestedProfit =
    mtmValue !== undefined && lpValue !== undefined && mtmValue > lpValue ? mtmValue - lpValue : undefined;
  const unvestedDisplay = formatBalance(unvestedProfit, decimals);
  // Profit forfeited by withdrawing the currently-entered amount now: each burned share gives
  // up the gain above your entry price (markPrice − entryPrice). Scales with the amount typed;
  // falls back to the full position's unvested profit before an amount is entered.
  const forfeitedProfit =
    capActive &&
    mode === "withdraw" &&
    markPrice !== undefined &&
    vestEntryPrice !== undefined &&
    markPrice > vestEntryPrice
      ? ((sharesPreview ?? lpShares ?? 0n) * (markPrice - vestEntryPrice)) / WAD
      : undefined;
  const forfeitedDisplay = formatBalance(forfeitedProfit, decimals);
  // Shares-burned basis for the vesting-forfeit estimate: the exact preview when it
  // resolves; under an E415-blocked preview (expired swap pending auto-settle) fall back
  // to a pool-state approximation — full exits burn all shares, partials ceil-divide by
  // the (cap-clamped) burn price, which viewMarketPoolState still returns in E415 states.
  // Without the fallback the warning would vanish in exactly the flow it guards.
  const forfeitSharesBasis = (() => {
    if (mode !== "withdraw") return undefined;
    if (previewSharesBurned !== undefined) return previewSharesBurned;
    if (previewErrorCode !== "E415") return undefined;
    if (isFullWithdraw) return lpShares;
    if (requiredAmount === undefined || poolState === undefined || poolState.burnPrice === 0n) return undefined;
    const price =
      capActive && vestEntryPrice && vestEntryPrice < poolState.burnPrice ? vestEntryPrice : poolState.burnPrice;
    return (requiredAmount * WAD + price - 1n) / price;
  })();
  // Display basis for the "≈ shares" line: the exact preview, else (E415) the pool-state
  // approximation — deposits floor-divide by the mint price; withdrawals reuse the basis above.
  const sharesEstimate =
    sharesPreview !== undefined
      ? sharesPreview
      : previewErrorCode !== "E415"
        ? undefined
        : mode === "supply"
          ? poolState !== undefined && poolState.mintPrice > 0n && requiredAmount !== undefined
            ? (requiredAmount * WAD) / poolState.mintPrice
            : undefined
          : forfeitSharesBasis;
  // Matching amount-out basis: exact preview, else (E415) the pinned partial amount /
  // cap-aware full-exit value.
  const forfeitAmountOutBasis =
    previewAmountOut !== undefined
      ? previewAmountOut
      : previewErrorCode === "E415" && mode === "withdraw"
        ? isFullWithdraw
          ? lpValue
          : requiredAmount
        : undefined;
  // Pro-rata slice of the pool's undripped vesting reserve left behind by this withdrawal:
  // ceil(vestingOutstanding × sharesBurned / totalShares). Burned shares stop collecting the
  // drip — their slice is split among the shares that remain (mirrors VirtualShareLib's
  // Ceil-rounded deduction, so this never understates the give-up).
  const forfeitedVesting =
    forfeitSharesBasis !== undefined &&
    forfeitSharesBasis > 0n &&
    poolState !== undefined &&
    poolState.totalShares > 0n &&
    poolState.vestingOutstanding > 0n
      ? (poolState.vestingOutstanding * forfeitSharesBasis + poolState.totalShares - 1n) / poolState.totalShares
      : undefined;
  const forfeitedVestingDisplay = formatBalance(forfeitedVesting, decimals);
  // Escalate to an alert only when material — ≥2% of what the withdrawal pays out.
  // Trivial amounts just get the inline line under the shares preview.
  const vestingForfeitMaterial =
    forfeitedVesting !== undefined &&
    forfeitAmountOutBasis !== undefined &&
    forfeitAmountOutBasis > 0n &&
    forfeitedVesting * 50n >= forfeitAmountOutBasis;
  const vestingForfeitPctDisplay = vestingForfeitMaterial
    ? ((Number(forfeitedVesting) / Number(forfeitAmountOutBasis)) * 100).toFixed(1)
    : null;
  // When there's unvested profit to forfeit, gate the withdraw button behind an explicit ack.
  const requiresForfeitAck = forfeitedProfit !== undefined && forfeitedProfit > 0n;

  const availableBalance = mode === "supply" ? walletBalance : withdrawableAmount;
  const availableDisplay = formatBalance(availableBalance, decimals);
  const amountInvalid = !amount || Number(amount) <= 0 || requiredAmount === undefined;
  const exceedsAvailable =
    requiredAmount !== undefined && availableBalance !== undefined && requiredAmount > availableBalance;

  const isSettling = settleProgress !== null;
  const isBusy = isSupplying || isWithdrawing || isApproving || isSettling || isSubmitting;
  return (
    <div
      className={`supply-liquidity-widget supply-liquidity-widget--${theme} card${sticky ? " lg:sticky lg:top-6" : ""}`}
      style={{ overflow: "visible" }}
    >
      <div className="card-body">
        <h2 className="supply-liquidity-widget__title">{title}</h2>
        {!supplyPaused && (
          <>
            <p className="text-sm text-base-content/70">
              Provide liquidity to receive LP shares in this market&apos;s pool. They earn fees from swaps, and can rise
              or fall in value as the pool gains or loses on its open swaps.
            </p>
            <p className="text-xs text-base-content/50 italic mt-1">
              Note: supply/withdraw will first settle any expired swaps in this market.
            </p>

            <div className="bg-base-200 p-3 mt-2" {...tourAnchor(MARKET_TOUR.supplyPosition)}>
              <div className="text-xs font-semibold uppercase tracking-wide text-base-content/50 mb-1">
                Your Position
              </div>
              {!connectedAddress ? (
                <div className="text-lg font-bold">--</div>
              ) : (
                <>
                  {/* Headline: true mark-to-market worth (shares × current share price). */}
                  <div className="text-lg font-bold flex items-center">
                    <span>
                      {mtmDisplay} {symbolDisplay}
                    </span>
                    <InfoTip>
                      Mark-to-market value of your position at the current burn price — what your shares would fetch on
                      exit, before any vest cap.
                    </InfoTip>
                  </div>
                  <div className="text-xs text-base-content/60 flex items-center gap-1 mt-1">
                    <span>
                      <span className="font-semibold">Available:</span> {withdrawableDisplay} {symbolDisplay}
                    </span>
                    <InfoTip>
                      {capActive
                        ? "Capped at your entry price during the vest window. Withdrawing now forfeits unvested profit."
                        : "What you can withdraw right now (no vest cap active)."}
                    </InfoTip>
                  </div>
                  {capActive && (
                    <>
                      <div className="text-xs text-base-content/60 flex items-center gap-1">
                        <span>
                          <span className="font-semibold">Unvested Amount:</span> {unvestedDisplay} {symbolDisplay}
                        </span>
                        <InfoTip>Profit above your entry price that stays locked until your vest window ends.</InfoTip>
                      </div>
                      <div className="text-xs text-base-content/60 flex items-center gap-1">
                        <span>
                          <span className="font-semibold">Vesting ends in:</span> {vestRemainingLabel ?? "--"}
                        </span>
                        <InfoTip>
                          When the profit cap lifts and your full mark-to-market value becomes withdrawable.
                        </InfoTip>
                      </div>
                    </>
                  )}
                  {vestingClaim !== undefined && (
                    <div className="text-xs text-base-content/60 flex items-center gap-1">
                      <span>
                        <span className="font-semibold">Vesting into pool:</span>{" "}
                        {formatBalance(vestingClaim, decimals)} {symbolDisplay}
                      </span>
                      <InfoTip>
                        Your share of pool gains from recently early-exited or liquidated swaps, released into the pool
                        gradually. It flows into your position value automatically as it vests — no action needed. 0
                        means nothing is currently vesting.
                      </InfoTip>
                    </div>
                  )}
                  <div className="text-xs text-base-content/60 flex items-center gap-1">
                    <span>
                      <span className="font-semibold">Shares:</span> {sharesDisplay}
                    </span>
                    <InfoTip>Your pool shares. Position value = shares × current burn price.</InfoTip>
                  </div>
                </>
              )}
            </div>
          </>
        )}

        <div role="tablist" className="tabs tabs-boxed mt-4 w-full" {...tourAnchor(MARKET_TOUR.supplyMode)}>
          <button
            role="tab"
            aria-selected={mode === "supply"}
            className={`tab flex-1 justify-center whitespace-nowrap ${mode === "supply" ? "tab-active" : ""}`}
            onClick={() => {
              setMode("supply");
              setAmount("");
              setForfeitAck(false);
            }}
          >
            Supply
          </button>
          <button
            role="tab"
            aria-selected={mode === "withdraw"}
            className={`tab flex-1 justify-center whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50 ${mode === "withdraw" ? "tab-active" : ""}`}
            disabled={supplyPaused}
            onClick={() => {
              setMode("withdraw");
              setAmount("");
              setForfeitAck(false);
            }}
          >
            Withdraw
          </button>
        </div>

        {supplyPaused ? (
          <div className="alert alert-warning mt-3 py-2 text-xs text-base-content/80!">
            <span>Supplying liquidity to this market is not allowed at this time.</span>
          </div>
        ) : (
          <>
            <div className="form-control mt-3" {...tourAnchor(MARKET_TOUR.supplyAmount)}>
              <label className="label py-1 max-lg:w-full max-lg:flex-wrap max-lg:justify-between max-lg:gap-x-2 max-lg:whitespace-normal">
                <span className="label-text text-xs text-base-content/60">Amount</span>
                <span className="label-text-alt text-xs text-base-content/60">
                  Available: {availableDisplay} {symbolDisplay}
                </span>
              </label>
              <div className="flex gap-2">
                <LocaleNumberInput
                  placeholder="0.00"
                  className="input input-bordered flex-1"
                  value={amount}
                  onValueChange={setAmount}
                  maxDecimals={decimals}
                  disabled={isBusy}
                  aria-label={mode === "supply" ? "Amount to supply" : "Amount to withdraw"}
                  enterKeyHint="done"
                  autoComplete="off"
                />
                <button
                  className="btn btn-outline btn-sm max-lg:h-auto max-lg:self-stretch"
                  onClick={handleMax}
                  disabled={isBusy || !connectedAddress || availableBalance === undefined}
                >
                  MAX
                </button>
              </div>
              {sharesEstimate !== undefined && sharesEstimate > 0n && (
                <div className="py-1 text-xs text-base-content/60">
                  ≈ {formatBalance(sharesEstimate, decimals)} shares {mode === "supply" ? "minted" : "redeemed"}
                  {isFullWithdraw && " (full position)"}
                </div>
              )}
              {mode === "withdraw" && forfeitedVesting !== undefined && forfeitedVesting > 0n && (
                <div className="py-1 text-xs text-base-content/60 flex items-center gap-1">
                  <span>
                    Forfeits ≈ {forfeitedVestingDisplay} {symbolDisplay} of your vesting claim
                  </span>
                  <InfoTip>
                    Redeemed shares stop collecting the pool&apos;s remaining vesting drip — their share of it is split
                    among the LPs who stay. Withdraw after the drip completes to collect it instead.
                  </InfoTip>
                </div>
              )}
              {mode === "withdraw" && vestingForfeitMaterial && (
                <div className="alert alert-warning mt-2 py-2 text-xs text-base-content/70!">
                  <span>
                    This withdrawal forfeits{" "}
                    <span className="font-bold">
                      ≈ {forfeitedVestingDisplay} {symbolDisplay}
                    </span>{" "}
                    (~{vestingForfeitPctDisplay}% of what you&apos;d receive) — your share of the pool&apos;s remaining
                    vesting drip, which will be split among the LPs who stay.
                  </span>
                </div>
              )}
              {exceedsAvailable && (
                <div className="label py-1">
                  <span className="label-text-alt text-error">Exceeds available balance</span>
                </div>
              )}
              {previewUnavailable && (
                <div className="label py-1 max-lg:whitespace-normal">
                  <span className="label-text-alt text-warning">
                    Preview unavailable — the on-chain preview call failed, so{" "}
                    {mode === "supply" ? "deposits are" : "withdrawals are"} temporarily disabled.
                  </span>
                </div>
              )}
              {mode === "withdraw" && withdrawPreviewCode === "E419" && (
                <div className="alert alert-info mt-2 py-2 text-xs text-base-content/70!">
                  <span>
                    Full exit is briefly unavailable: recent settlement gains are still vesting into the pool
                    {currentDripEnd ? ` (until ~${new Date(currentDripEnd * 1000).toLocaleString()})` : ""}. Try again
                    later, or withdraw slightly less than your full position.
                  </span>
                </div>
              )}
              {mode === "withdraw" && capActive && (
                <div className="alert alert-warning mt-2 py-2 text-xs text-base-content/70!">
                  <span>
                    Profit cap active: withdrawing now burns your shares at your entry price.{" "}
                    {forfeitedProfit !== undefined && forfeitedProfit > 0n && (
                      <>
                        You&apos;d forfeit{" "}
                        <span className="font-bold">
                          ~{forfeitedDisplay} {symbolDisplay}
                        </span>{" "}
                        in unvested profit.{" "}
                      </>
                    )}
                    Withdraw after your vest ends to capture it.
                  </span>
                </div>
              )}
              {requiresForfeitAck && (
                <label className="mt-2 flex cursor-pointer items-start gap-2">
                  <input
                    type="checkbox"
                    className="checkbox checkbox-sm checkbox-warning mt-0.5 shrink-0"
                    checked={forfeitAck}
                    onChange={e => setForfeitAck(e.target.checked)}
                  />
                  <span className="text-xs text-base-content/80">
                    I understand withdrawing now forfeits unvested profit
                  </span>
                </label>
              )}
              {mode === "supply" && depositsBlocked && (
                <div className="alert alert-error mt-2 py-2 text-xs text-base-content/80!">
                  <span>
                    Deposits are blocked: this pool was wiped out by settlement losses but still has outstanding LP
                    shares. Depositing now would price your collateral at the floor and immediately share it with those
                    worthless shares, diluting you. Wait for the market to be reset before supplying.
                  </span>
                </div>
              )}
              {mode === "supply" && capActive && (
                <div className="alert alert-warning mt-2 py-2 text-xs text-base-content/70!">
                  <span>
                    Profit cap active: deposits made now convert at the current share price, but reset your vesting
                    period.
                  </span>
                </div>
              )}

              {/* Advanced: slippage tolerance between the on-chain preview and execution.
              Default-on at 50 bps; 0/blank disables protection entirely. */}
              <details
                className="group form-control mt-3"
                open={showAdvanced}
                onToggle={e => setShowAdvanced((e.target as HTMLDetailsElement).open)}
              >
                {/* Below lg: a 44px disclosure row with a rotating chevron instead of an underlined link. */}
                <summary className="cursor-pointer select-none mb-2 list-none [&::-webkit-details-marker]:hidden text-sm text-base-content/70 hover:text-base-content underline underline-offset-2 max-lg:flex max-lg:min-h-11 max-lg:items-center max-lg:justify-between max-lg:text-[15px] max-lg:no-underline">
                  {showAdvanced ? "Hide advanced options" : "See advanced options"}
                  <ChevronRightIcon
                    aria-hidden="true"
                    className="h-4 w-4 text-base-content/50 transition-transform group-open:rotate-90 lg:hidden"
                    strokeWidth={2}
                  />
                </summary>
                <div className="form-control">
                  <div className="flex justify-between items-center mb-1">
                    <span className="text-sm text-base-content/70">
                      Max slippage
                      <InfoTip width="w-64">
                        {mode === "supply"
                          ? "Reverts if you would receive more than this tolerance fewer shares than previewed (the mint price moved between preview and execution). 0 disables protection."
                          : isFullWithdraw
                            ? "Reverts if you would receive more than this tolerance less collateral than previewed (the burn price moved between preview and execution). 0 disables protection."
                            : "On a partial withdrawal the token amount out is fixed, so an adverse share-price move burns more shares than previewed. Reverts if it would burn more than this tolerance above the preview. 0 disables protection."}
                      </InfoTip>
                    </span>
                    <span className="text-xs text-base-content/60">bps</span>
                  </div>
                  <input
                    type="number"
                    inputMode="numeric"
                    enterKeyHint="done"
                    autoComplete="off"
                    min="0"
                    step="1"
                    placeholder="50"
                    className="input input-bordered"
                    value={slippageBps}
                    onChange={e => setSlippageBps(sanitizeBps(e.target.value))}
                  />
                  {mode === "supply" && minSharesOutArg > 0n && (
                    <div className="text-xs text-base-content/60 mt-1">
                      Reverts if fewer than ≈ {formatBalance(minSharesOutArg, decimals)} shares would be minted
                    </div>
                  )}
                  {mode === "withdraw" && maxSharesToRedeemArg > 0n && (
                    <div className="text-xs text-base-content/60 mt-1">
                      Reverts if more than ≈ {formatBalance(maxSharesToRedeemArg, decimals)} shares would be burned
                    </div>
                  )}
                  {mode === "withdraw" && minCollateralOutArg > 0n && (
                    <div className="text-xs text-base-content/60 mt-1">
                      Reverts if less than ≈ {formatBalance(minCollateralOutArg, decimals)} {symbolDisplay} would be
                      received
                    </div>
                  )}
                  {slippageWad === null && (
                    <div className="text-xs text-warning mt-1">Slippage protection is off (0 bps).</div>
                  )}
                </div>
              </details>
            </div>

            {/* Below lg: a sticky action bar pinned above the tab bar on a frosted strip, matching the
                order form's, so the primary action stays reachable while the amount is edited. */}
            <div
              className="mt-3 max-lg:sticky max-lg:bottom-[var(--app-bottom-inset)] max-lg:z-20 max-lg:-mx-[var(--card-p,1.5rem)] max-lg:rounded-t-2xl max-lg:border-t max-lg:border-base-content/10 max-lg:bg-base-100/95 max-lg:px-4 max-lg:pt-2.5 max-lg:pb-3 max-lg:backdrop-blur-xl max-lg:backdrop-saturate-150"
              {...tourAnchor(MARKET_TOUR.supplySubmit)}
            >
              {/* <ConnectGate> enforces the geofence + ToS gate and renders the supply/withdraw actions only once connected. */}
              <ConnectGate className="w-full max-lg:h-[3.25rem] max-lg:text-base">
                {() =>
                  mode === "supply" ? (
                    // Skip the approval prompt for a blocked pool — there's nothing to approve for, so fall
                    // through to the disabled "Deposits Blocked" button rather than inviting a pointless approve.
                    requiresApproval && !depositsBlocked ? (
                      <button
                        className="btn btn-primary w-full max-lg:h-[3.25rem] max-lg:text-base"
                        onClick={handleApprove}
                        disabled={!tokenAddress || !swapCoreAddress || isApproving}
                      >
                        {isApproving ? "Approving..." : `Approve ${symbolDisplay}`}
                      </button>
                    ) : (
                      <button
                        className="btn btn-success w-full max-lg:h-[3.25rem] max-lg:text-base"
                        onClick={handleSupply}
                        disabled={amountInvalid || exceedsAvailable || isBusy || depositsBlocked || previewNotReady}
                      >
                        {isSettling
                          ? `Settling expired ${settleProgress!.done}/${settleProgress!.total}...`
                          : isSupplying
                            ? "Depositing..."
                            : depositsBlocked
                              ? "Deposits Blocked"
                              : previewPending
                                ? "Loading Preview..."
                                : "Deposit"}
                      </button>
                    )
                  ) : (
                    <button
                      className="btn btn-primary w-full max-lg:h-[3.25rem] max-lg:text-base"
                      onClick={handleWithdraw}
                      disabled={
                        amountInvalid ||
                        exceedsAvailable ||
                        isBusy ||
                        (requiresForfeitAck && !forfeitAck) ||
                        previewNotReady
                      }
                    >
                      {isSettling
                        ? `Settling expired ${settleProgress!.done}/${settleProgress!.total}...`
                        : isWithdrawing
                          ? "Withdrawing..."
                          : previewPending
                            ? "Loading Preview..."
                            : "Withdraw"}
                    </button>
                  )
                }
              </ConnectGate>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

export default SupplyLiquidityWidget;
