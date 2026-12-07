import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUnits, maxInt256, maxUint256, parseUnits } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { getAccount } from "wagmi/actions";
import type { SwapSuccessDetails } from "~~/components/SwapSuccessModal";
import deployedContracts from "~~/contracts/deployedContracts";
import { useScaffoldReadContract, useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useOracleDescription } from "~~/hooks/scaffold-eth/useOracleDescription";
import { useGlobalState } from "~~/services/store/store";
import { wagmiConfig } from "~~/services/web3/wagmiConfig";
import { marketLabel } from "~~/utils/analytics";
import type { ProductLine } from "~~/utils/analytics/pageContext";
import {
  DEFAULT_TOTAL_IN_SLIPPAGE_BPS,
  REFINE_TOLERANCE_RECIPROCAL,
  SECONDS_IN_YEAR as SECONDS_IN_YEAR_OW,
  WAD as WAD_OW,
  calculateLpCollateral,
  calculateMaxNotionalSize,
  calculateMinNotional,
  effectiveRateWad,
  estimateNotionalForTotal,
  estimateTotalRequired,
} from "~~/utils/orderCalculations";
import { isSafeConnector } from "~~/utils/safeWallet";
import { indexerChainName, notification } from "~~/utils/scaffold-eth";
import {
  MarketData,
  useAllowanceGate,
  useAvailableLiquidity,
  useBaseSwapRate,
  useBuySwap,
  useCurrentReferenceRate,
  usePreviewUtilizationFee,
  useRequiredBuyerCollateral,
  useRiskPremium,
  useSwapRate,
  useTokenDecimals,
  useTokenSymbol,
} from "~~/utils/swapMarkets";
import { createdSwapFromReceipt } from "~~/utils/swapReceipt";

/** Which denomination the amount input and slider are expressed in. */
export type InputMode = "notional" | "total";

/**
 * Refinement passes allowed per typed total. The util fee moves with the notional being solved for,
 * so the first solve lands off on a market with a live fee curve. Sized from a sweep of 16,128
 * (market config × ask) pairs against the exact contract math: 93% converge within three passes and
 * eight clears every case, including asks for the pool's entire capacity. Passes only cost a round
 * trip when one is actually needed, so the budget is set at the tail rather than the mode.
 */
const MAX_REFINE_PASSES = 8;
// Refining stops once the quoted total is within target / REFINE_TOLERANCE_RECIPROCAL of the target
// (utils/orderCalculations, shared with /get-started's Max chip, which must stay inside that tolerance).

/**
 * Exponent applied to the target/quote ratio on the first pass, before there are two quotes to fit a
 * curve through. Half-steps: the cost curve is superlinear everywhere (see the refinement effect),
 * so an undamped first step is the one most likely to overshoot into an oscillation.
 */
const SEED_STEP_EXPONENT = 0.5;
/**
 * Bounds on the fitted local exponent. Below MIN the fit is noise (two quotes a hair apart, or a
 * flat stretch of the curve) and the seed exponent is safer; above MAX the implied step is so small
 * that the pass is wasted, and no real stretch of the fee curve is that steep.
 */
const MIN_FIT_EXPONENT = 0.2;
const MAX_FIT_EXPONENT = 8;
/** Fixed-point scale for applying a float step factor to a base-unit bigint. */
const STEP_FACTOR_SCALE = 1_000_000_000;

/**
 * What a mined buySwap resolved to. `createdSwapId` and `successDetails` are absent when the
 * receipt's SwapCreated log could not be read or decoded; the order still filled.
 */
export type SwapOrderSubmitResult = {
  hash: `0x${string}`;
  createdSwapId?: string;
  successDetails?: SwapSuccessDetails;
  /** The SwapCreated log's decoded args: the position exactly as it filled, for a host that rebuilds its figures. */
  swapCreatedArgs?: Record<string, unknown>;
};

/**
 * Why a submit() that got as far as the wallet resolved undefined, for a host that words it itself
 * (the `onSubmitOutcome` option). `queued`: a Safe proposal is waiting on the Safe's other owners;
 * nothing has executed yet and it may still be rejected. `failed`: the send threw (declined in the
 * wallet, a pre-flight revert, a reverted receipt, another write still in flight); `error` is what
 * it threw.
 */
export type SwapOrderSubmitOutcome = { kind: "queued" } | { kind: "failed"; error: unknown };

/**
 * The order pipeline behind a swap-buying ticket: the amount in either denomination, the live
 * quote (both base rates, util fee, risk premium, buyer collateral, protocol fee, liquidation
 * bounty), the total-spend solver, the slippage bounds, the allowance gate and buySwap itself.
 *
 * It is the ONE buy path. OrderWidget (the /market/[marketId] card and the /predict modal) and every
 * other ticket UI consume it; none re-derives a quote or rebuilds the buySwap args. A second,
 * re-implemented path already drifted from this one and shipped money bugs (wrong base rate, an
 * approval short by fee + bounty, allowance loading ignored, no E503 floor; see
 * tasks/plan-predict-page.md and tasks/lessons.md). Fix pricing here, never in a host.
 *
 * Invariants for callers:
 * - Only enable the buy action on `canSubmit`, rendered inside <ConnectGate> (geofence, wallet,
 *   screening and Terms are NOT checked here). `canSubmit` is exactly what OrderWidget's Buy button
 *   requires: not mid-buy, a non-zero notional that has settled through the debounce, a converged
 *   total-mode solve, not below the E503 floor, every slippage anchor read, a fresh non-reloading
 *   quote, the allowance read landed, and no approval outstanding. When `needsApproval`, offer
 *   `approve()` in its place. `submit()` itself re-checks only decimals, a non-zero debounced
 *   notional and `notionalPending`, so it is no substitute for the gate.
 * - Never round-trip notional and total through each other. `notionalSize` is the source of truth
 *   in both modes; a spend goes in through `applyTotalTarget` / `commitAmount` and the solver moves
 *   the notional to meet it. Do not convert a displayed total back into a notional in a host.
 * - Only use quote figures solved for the notional on screen. `totalBuyerRequired` and
 *   `effectiveLeverage` are already null unless `quoteIsFresh`; anything a host derives from
 *   `requiredCollateralBN` must check `quoteIsFresh` (and `notionalPending`) itself.
 * - The actions (`applyTotalTarget`, `commitAmount`, `switchInputMode`, `approve`, `submit`) are
 *   plain closures rebuilt every render, as they were inside OrderWidget. Call them from event
 *   handlers; an effect that lists one as a dependency re-runs every render.
 * - `submit()` resolves undefined when nothing executed on-chain: a guard tripped, the write
 *   refused to send (no wallet, a network it could not switch to; it toasts why), a Safe proposal
 *   was queued, or the transaction failed (logged, and E510/E511 toasted, here). Otherwise it has
 *   already reset the order and stitched the optimistic position, and resolves the hash for the
 *   host's own success UI. Its return type does not say which of these happened.
 * - A host that words the queued and failed cases itself passes `onSubmitOutcome`. It is called
 *   once, before submit() resolves undefined, with `queued` (a Safe is connected on this network and
 *   the proposal awaits its owners) or `failed` (the error is still logged here), and the E510/E511
 *   toast is then the host's to show, as are the write's error toasts (the pre-flight revert and the
 *   transactor's failure toasts are skipped: `notifyErrors: false`). Its other toasts still appear:
 *   loading, success, the Safe notice, and a refused send's reason. It is not called for a filled
 *   order, a tripped guard or a refused send. Without the option, submit() behaves exactly as it
 *   does for OrderWidget.
 * - `settledTotalString()` is what the position on screen actually costs, from the contract quote,
 *   and null unless that quote belongs to the notional on screen. It is the spend to offer after
 *   `solveFailed` ("the closest is …"); never derive that figure in a host.
 */
export const useSwapOrder = ({
  market,
  marketId,
  analyticsProduct,
  initialInputMode = "notional",
  onSubmitOutcome,
}: {
  market: MarketData;
  marketId: string;
  /** Product line the approve and open_swap transaction events are counted under. */
  analyticsProduct: ProductLine;
  /**
   * Denomination the amount starts in, and falls back to when the market changes. In "notional" the
   * size carries across a market change; in "total" the typed spend does, and is re-solved against
   * the new market (see the reset effect).
   */
  initialInputMode?: InputMode;
  /**
   * Hears why submit() resolved undefined after reaching the wallet: a queued Safe proposal or a
   * failure (see SwapOrderSubmitOutcome and the invariants above). Supplying it hands the E510/E511
   * toast, and the write's error toasts, to the host. OrderWidget does not pass it.
   */
  onSubmitOutcome?: (outcome: SwapOrderSubmitOutcome) => void;
}) => {
  const { address: connectedAddress } = useAccount();
  const { targetNetwork } = useTargetNetwork();
  const [notionalSize, setNotionalSize] = useState("0");
  const [debouncedNotionalSize, setDebouncedNotionalSize] = useState("0");
  // Denomination of the amount control. `notionalSize` stays the source of truth in BOTH modes —
  // buySwap takes a notional and every quote read keys off it. In total mode `totalTarget` records
  // what the user asked to spend and the notional is solved from it; the two are never round-tripped
  // back through each other (see estimateNotionalForTotal's note on why that would drift).
  const [inputMode, setInputMode] = useState<InputMode>(initialInputMode);
  const totalMode = inputMode === "total";
  const [totalTarget, setTotalTarget] = useState<string>("0");
  // Secant passes spent on the current divergence episode. Reset when the target changes AND on
  // every convergence, so a later rate move gets a fresh budget rather than inheriting an exhausted
  // one — the quote moves with the market, not only with user intent.
  const [refinePasses, setRefinePasses] = useState(0);
  // The solve stopped without reaching the target. Distinct from "spent its budget": it is what
  // stops the spinner, and it must NEVER be read as success — `totalSolvePending` keys off actual
  // convergence alone, so a failed solve leaves submit blocked instead of releasing it.
  const [solveFailed, setSolveFailed] = useState(false);
  // The previous (notional, quoted total) pair of the current episode, which the refinement fits a
  // local power law through. A ref rather than state: it is an input to the next step, never
  // something the render reads, and storing it in state would re-run the effect that writes it.
  // Cleared wherever `refinePasses` is, so a fit never spans two different targets or markets.
  const refinePrevRef = useRef<{ notional: bigint; quote: bigint } | null>(null);
  // Slippage protection. On by default at the tolerances below, whether or not the Advanced
  // disclosure is open — the disclosure only controls visibility, never whether the bounds are
  // sent. A buyer who wants a bound loosened, tightened or off edits (or clears) its field.
  const [rateSlippageBps, setRateSlippageBps] = useState("10");
  const [feeSlippageBps, setFeeSlippageBps] = useState("10");
  // Total-cost tolerance: caps tokens pulled from the buyer (maxTotalIn). Sized a bit looser
  // than the rate/fee bps since collateral moves with abs(baseRate), which the rate bound
  // doesn't fully constrain (see SwapCore.buySwap NatSpec).
  const [totalInSlippageBps, setTotalInSlippageBps] = useState(String(DEFAULT_TOTAL_IN_SLIPPAGE_BPS));
  // Slippage bps inputs are integer-only. Strip anything before a decimal (so "12.5"
  // doesn't become "125") and drop non-digits (including a typed "-" — bpsToWad would
  // otherwise treat a negative as the "off" sentinel and silently disable protection).
  const sanitizeBps = (v: string) => v.split(".")[0].replace(/[^0-9]/g, "");

  // Paired markets do NOT share one base-rate quote: on a Cumulative pair the BUY_FIXED side's
  // baseSwapRateOracle serves the compounded-equivalent (bumped) quote and the BUY_FLOATING side's
  // the raw quote. SwapCore.buySwap prices the swap, gates capacity (E508), anchors the BUY_FLOATING
  // rateBound (E510) and sizes LP backing (E503) off THIS market's own quote, but sizes buyer
  // collateral off the larger-magnitude of the two (see the collateralBaseRate block in buySwap).
  // Read both and mirror that split — quoting everything off the twin understates capacity,
  // collateral and the maxTotalIn cap. watch: these anchor the tx's slippage bounds and collateral.
  const correspondingMarketId = market?.correspondingMarketId;
  const { baseRate: ownBaseRateRaw } = useBaseSwapRate(marketId, { watch: true });
  const ownBaseRateValue = (Array.isArray(ownBaseRateRaw) ? ownBaseRateRaw[0] : ownBaseRateRaw) as bigint | undefined;
  const { baseRate: twinBaseRateRaw } = useBaseSwapRate(correspondingMarketId, { watch: true });
  const twinBaseRateValue = (Array.isArray(twinBaseRateRaw) ? twinBaseRateRaw[0] : twinBaseRateRaw) as
    | bigint
    | undefined;

  // Larger-magnitude quote of the pair, matching buySwap's collateralBaseRate. Fail closed: while a
  // paired market's twin quote is still resolving, collateral stays unknown rather than understated.
  const collateralBaseRateValue = useMemo<bigint | undefined>(() => {
    if (ownBaseRateValue === undefined) return undefined;
    if (!correspondingMarketId) return ownBaseRateValue;
    if (twinBaseRateValue === undefined) return undefined;
    const absOwn = ownBaseRateValue < 0n ? -ownBaseRateValue : ownBaseRateValue;
    const absTwin = twinBaseRateValue < 0n ? -twinBaseRateValue : twinBaseRateValue;
    return absTwin > absOwn ? twinBaseRateValue : ownBaseRateValue;
  }, [ownBaseRateValue, twinBaseRateValue, correspondingMarketId]);

  // Capacity gate parity: buySwap computes availableLiquidity from this market's own base rate.
  const { availableLiquidity } = useAvailableLiquidity(
    marketId,
    ownBaseRateValue,
    market.swapTerm,
    market.leverageMultiplier,
    { watch: true }, // E508 gate / max size for a pending trade — keep the capacity number live.
  );

  // Swap token decimals + symbol — needed for the minNotional floor calculation,
  // calculateMaxNotionalSize, formatted displays, and downstream required-collateral / approval logic.
  const { data: swapTokenDecimals } = useTokenDecimals(market.swapToken, Number(targetNetwork.id));
  const swapTokenDecimalsNum = Array.isArray(swapTokenDecimals)
    ? Number(swapTokenDecimals[0])
    : Number(swapTokenDecimals);
  // `decimals() == 0` is a valid ERC20 reading, so truthiness is the wrong "has it been read yet"
  // test — an unresolved read is `Number(undefined)`, i.e. NaN, which is what isFinite catches.
  // Everything downstream gates on THIS rather than on the raw read or on a `> 0` stand-in: a
  // zero-decimal token that clears the sizing gates but trips a truthiness check somewhere later
  // is a quotable, approvable order whose Buy silently does nothing.
  const decimalsReady = Number.isFinite(swapTokenDecimalsNum) && swapTokenDecimalsNum >= 0;
  const { symbol: tokenSymbol } = useTokenSymbol(market.swapToken);
  // Market display name for the success modal — same source as the market page title. The hook
  // dedupes via a module cache, so this reuses the page's read rather than adding an RPC call.
  const { oracleDescription } = useOracleDescription(market.referenceRateOracle);
  const marketName =
    oracleDescription === "Loading..." || oracleDescription === "Oracle" ? undefined : String(oracleDescription);

  // Slider exposes the full available liquidity (rounded down to nearest 10 token units).
  const maxNotionalSize = calculateMaxNotionalSize(availableLiquidity, swapTokenDecimalsNum, 1.0);

  // Smallest notional (base units) whose collateral clears market.minCollateral — buySwap reverts
  // E503 below it. Collateral is notional × rate × term/year ÷ leverage, so this depends on the live
  // own-rate quote (null while it loads). Tracks the LP side, which is the binding one.
  const minNotionalBaseUnits = useMemo<bigint | null>(() => {
    if (!market.minCollateral || !market.leverageMultiplier || !market.swapTerm || ownBaseRateValue === undefined) {
      return null;
    }
    return calculateMinNotional(market.minCollateral, ownBaseRateValue, market.swapTerm, market.leverageMultiplier);
  }, [market.minCollateral, market.leverageMultiplier, market.swapTerm, ownBaseRateValue]);

  // Slider floor in whole-token units; rounds up so the clamp never lands just under the threshold.
  const minNotionalSize = useMemo(() => {
    if (minNotionalBaseUnits === null || !decimalsReady) return 0;
    return Math.ceil(Number(minNotionalBaseUnits) / 10 ** swapTokenDecimalsNum);
  }, [minNotionalBaseUnits, decimalsReady, swapTokenDecimalsNum]);

  // A whole-token count (always an integer here) in base units. toFixed goes exponential at >= 1e21
  // and parseUnits rejects that; above that cliff the fractional part is already below float
  // resolution, so the integer spelling loses nothing. undefined when the decimals are not readable
  // or the spelling does not parse — each caller decides what that should degrade to.
  const wholeNotionalToBaseUnits = useCallback(
    (whole: number): bigint | undefined => {
      if (!(whole > 0) || !decimalsReady) return undefined;
      try {
        return parseUnits(
          whole >= 1e21 ? BigInt(Math.trunc(whole)).toString() : whole.toFixed(0),
          swapTokenDecimalsNum,
        );
      } catch {
        return undefined;
      }
    },
    [decimalsReady, swapTokenDecimalsNum],
  );

  // Raise a too-small notional to the floor. Skipped when the floor exceeds the pool's capacity
  // (the E503 gate below still blocks submit) so the min/max clamps can't fight each other.
  const raiseToMinNotional = (value: number) =>
    value > 0 && value < minNotionalSize && minNotionalSize <= maxNotionalSize ? minNotionalSize : value;

  // A total-mode solve belongs to the market it was solved against. OrderWidget is NOT remounted on
  // a market change — MarketDirectionSelector router.push()es between two instances of the same
  // [marketId] segment and there is no key on the mount — so every piece of that solve would
  // otherwise carry over onto a different rate, term and pool. Fall back to the host's initial mode
  // (notional for OrderWidget) rather than re-solving: the notional survives (as it always has, so
  // the size carries across a direction flip), and re-deriving a spend needs the new market's rate,
  // which has not arrived at the moment this fires.
  //
  // A host that starts in spend mode keeps the other half instead: the spend the user typed is what
  // they asked for, and the old market's notional is the part that no longer means anything. Keeping
  // the notional there would let the seed effect below re-derive the target from what that notional
  // costs on the NEW market — silently re-pricing the spend (a typed 100 came back as ~480 against a
  // busier twin pool). With the notional cleared, the re-seed effect solves the kept spend afresh
  // once the new market's estimate resolves.
  useEffect(() => {
    // initialInputMode, not a literal "notional": this also runs on mount, which would otherwise
    // flip a host that starts in spend mode over to notional before its first input.
    setInputMode(initialInputMode);
    if (initialInputMode === "total") setNotionalSize("0");
    else setTotalTarget("0");
    setRefinePasses(0);
    setSolveFailed(false);
    refinePrevRef.current = null;
    // Keyed on the market alone: initialInputMode is where a reset lands, not a reason to reset.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marketId]);

  // Keep notional within [minNotionalSize, maxNotionalSize] when bounds change
  useEffect(() => {
    const currentNotional = Number(notionalSize);
    if (maxNotionalSize > 0 && currentNotional > maxNotionalSize) {
      setNotionalSize(maxNotionalSize.toString());
    } else if (currentNotional > 0 && currentNotional < minNotionalSize && minNotionalSize <= maxNotionalSize) {
      setNotionalSize(minNotionalSize.toString());
    }
  }, [maxNotionalSize, minNotionalSize, notionalSize]);

  // Debounce notional size changes for rate calculation
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedNotionalSize(notionalSize);
    }, 500);

    return () => clearTimeout(timer);
  }, [notionalSize]);

  // Buy swap hook
  const { writeContractAsync: buySwapAsync, isMining: isBuying } = useBuySwap();
  const publicClient = usePublicClient({ chainId: targetNetwork.id });
  const addOptimisticSwap = useGlobalState(s => s.addOptimisticSwap);

  // Ensure market data is properly typed
  const marketData = market as MarketData;

  // Calculate utilization fee for collateral calculation
  const notionalForCalc =
    Number(debouncedNotionalSize) > 0 && decimalsReady
      ? parseUnits(debouncedNotionalSize, swapTokenDecimalsNum)
      : BigInt(0);
  // Seasoned util fee from the contract drives the required-collateral read below, so the quoted
  // collateral matches what buySwap pulls. undefined while the read loads — downstream guards it
  // (required collateral stays null, submit stays disabled) rather than quoting on a stale fee.
  const { utilizationFee: utilFee } = usePreviewUtilizationFee(
    marketId,
    notionalForCalc > 0n ? notionalForCalc : undefined,
  );

  // Seasoned fee at the dust floor. It exists so the total-mode estimate never has to seed the fee
  // at zero: the fee is a large share of the collateral rate on a busy pool (the launch curve tops
  // out at a 20-30% kink fee against a ~4% base), so a zero seed misprices the first solve by that
  // whole ratio — a measured 12x on a 90%-utilized pool, with the slider's own spend bounds
  // inheriting the same error. A min-notional trade barely moves utilization, so this reads the
  // seasoned fee to within dust, which is exactly the right seed.
  //
  // Keyed on the dust floor rather than the live size, deliberately: it must stay READABLE while
  // `utilFee` is undefined, which is every notional change (usePreviewUtilizationFee re-keys with no
  // placeholderData). Gating it on a zero notional instead would collapse the estimate — and with it
  // totalModeReady and both slider bounds — to nothing on every keystroke.
  //
  // Keyed on `minNotionalSize` — the ROUNDED floor — rather than the raw `minNotionalBaseUnits` it
  // came from, because that rounded figure is the notional `minTotalSize` actually prices and the
  // smallest position the widget can select. Reading the fee at the unrounded floor quoted the bound
  // at a size nothing can choose: on a size-dependent fee curve the two cost differently, and once
  // that gap exceeds the refinement's 0.01% tolerance the minimum spend becomes an unreachable
  // target — the solver lowers the notional, the [min,max] clamp pushes it straight back onto
  // minNotionalSize, and the failed solve disables Buy for that selection outright.
  //
  // Falls back to one whole token when there is no dust floor to read at. minNotionalBaseUnits is
  // null whenever `market.minCollateral` is 0 — permissionless creation allows it, and `belowMinimum`
  // already guards for it — and the preview is disabled at an undefined notional, so without this
  // the estimate would never resolve on such a market and the ⇅ would sit disabled forever. Any dust
  // size reads the same seasoned fee, so the exact figure does not matter.
  const seedNotional = useMemo<bigint | undefined>(() => {
    if (!decimalsReady) return undefined;
    return wholeNotionalToBaseUnits(minNotionalSize) ?? 10n ** BigInt(swapTokenDecimalsNum);
  }, [minNotionalSize, wholeNotionalToBaseUnits, decimalsReady, swapTokenDecimalsNum]);
  const { utilizationFee: seedUtilFee } = usePreviewUtilizationFee(marketId, seedNotional);

  // The same reading at the OTHER end of the range, for the spend bounds only. A max-size position
  // takes ALL the remaining capacity, so the fee it pays is the saturated one — nothing like the
  // dust-floor fee above. Pricing the slider's right-hand stop at the dust fee understated the cost
  // of full capacity by 2.3× on a 70%-utilized 30d pool (354,681 against a true 818,318), which both
  // mislabelled the stop and — since applyTotalTarget clamps to it — put the top half of the pool
  // out of reach of total mode entirely.
  //
  // Keyed on the notional cap rather than the live size for the same reason `seedNotional` is: it
  // has to stay readable while `utilFee` is undefined, which is every keystroke. previewUtilizationFee
  // blends an over-capacity size at f(100%) rather than reverting, so a pool that shrank between
  // reads degrades to a slightly high bound, not an error.
  const maxNotionalBaseUnits = useMemo<bigint | undefined>(
    // maxNotionalSize is already a whole multiple of 10, so the helper's integer spelling is exact.
    () => wholeNotionalToBaseUnits(maxNotionalSize),
    [maxNotionalSize, wholeNotionalToBaseUnits],
  );
  const { utilizationFee: maxUtilFee } = usePreviewUtilizationFee(marketId, maxNotionalBaseUnits);

  // Get risk premium from oracle if set. useRiskPremium hardcodes riskPremiumWad to 0n and never
  // returns undefined, so `isLoading` is the ONLY way to tell "no premium" from "not read yet" —
  // without it a configured premium reads as 0 for a beat and every rate derived from it is
  // quoted too favourably.
  const {
    riskPremiumWad,
    isLoading: riskPremiumLoading,
    oracleInvalid,
  } = useRiskPremium((market as any).riskPremiumOracle, targetNetwork.id);

  // Current variable rate — the anchor for the "if the rate holds" scenario below. Same Views read
  // RateDisplay already makes, so react-query serves both from one request.
  const { referenceRateWad } = useCurrentReferenceRate(marketId);

  // Live all-in swapRate quote — only consumed for BUY_FIXED slippage. For BUY_FLOATING
  // the contract uses baseRate as the slippage anchor (the floating leg is derived at
  // settlement), so we don't need swapRate WAD there.
  const { swapRate: liveSwapRateWad } = useSwapRate(marketId, notionalForCalc > 0n ? notionalForCalc : undefined, {
    watch: true,
  });

  // Buyer collateral is sized off the larger-magnitude quote of the pair (see collateralBaseRateValue).
  const {
    requiredCollateral,
    solvedForNotional,
    isLoading: isRequiredCollateralLoading,
  } = useRequiredBuyerCollateral(
    marketId,
    debouncedNotionalSize,
    collateralBaseRateValue,
    utilFee, // utilization fee
    // Withhold the premium until it has actually been read. useRiskPremium returns 0n both while
    // loading and when the getRate read fails, so passing it raw quoted a premium-bearing market as
    // if it had none — understating the total, maxTotalIn and the approval, with nothing null for
    // the submit guards to catch. undefined is what the hook's own guard is already written against.
    riskPremiumLoading ? undefined : riskPremiumWad,
    marketData.swapTerm,
    marketData.leverageMultiplier,
    swapTokenDecimalsNum,
  );

  // The contract pulls `requiredCollateral + protocolFee + liquidationBounty` from the buyer
  // at buySwap (see SwapCore.sol:658-662). Mirror that math here so the displayed amount
  // matches the wallet deduction. Both extras are in swapToken base units.
  //
  //   liquidationBounty = requiredCollateral × liquidationIncentive / WAD
  //   protocolFee       = notional × protocolFeeRate × term / (YEAR × WAD)
  const { data: protocolFeeRateRawForTotal } = useScaffoldReadContract({
    contractName: "Admin",
    functionName: "PROTOCOL_FEE_RATE" as any,
    query: { staleTime: 30_000 },
  } as any);
  // NOT `?? 0n`: an unresolved rate would read as "the protocol charges nothing", understating the
  // total, maxTotalIn and the approval by the whole fee term with no null for the submit guards to
  // catch. Inert while the live rate is 0 — an E513 generator the day governance raises it.
  const protocolFeeRateWad = protocolFeeRateRawForTotal as unknown as bigint | undefined;

  const requiredCollateralBN = (requiredCollateral as bigint | null | undefined) ?? null;

  const liquidationBounty =
    requiredCollateralBN !== null && marketData.liquidationIncentive
      ? (requiredCollateralBN * marketData.liquidationIncentive) / WAD_OW
      : 0n;

  // null until the rate is known, which propagates into totalBuyerRequired below.
  const protocolFeeAmount =
    protocolFeeRateWad === undefined
      ? null
      : notionalForCalc > 0n && protocolFeeRateWad > 0n && marketData.swapTerm
        ? (notionalForCalc * protocolFeeRateWad * marketData.swapTerm) / (SECONDS_IN_YEAR_OW * WAD_OW)
        : 0n;

  // Only a total whose collateral was solved for the notional currently being quoted. Without this
  // the secant refinement below can divide the target by a total belonging to a DIFFERENT notional
  // and overshoot by that ratio — the reported 685 USDC target that solved to a 1,758 USDC position.
  const quoteIsFresh = solvedForNotional === debouncedNotionalSize;
  const totalBuyerRequired =
    requiredCollateralBN !== null && quoteIsFresh && protocolFeeAmount !== null
      ? requiredCollateralBN + liquidationBounty + protocolFeeAmount
      : null;

  // Dust gate parity: buySwap reverts E503 when either side's collateral lands below
  // market.minCollateral. Check both sides like the contract does; the LP side (own rate, no fees)
  // is the binding one. Null = still resolving; don't flag a false positive.
  const lpCollateralRequired = useMemo<bigint | null>(() => {
    if (
      notionalForCalc <= 0n ||
      ownBaseRateValue === undefined ||
      !marketData.swapTerm ||
      !marketData.leverageMultiplier
    ) {
      return null;
    }
    return calculateLpCollateral(notionalForCalc, ownBaseRateValue, marketData.swapTerm, marketData.leverageMultiplier);
  }, [notionalForCalc, ownBaseRateValue, marketData.swapTerm, marketData.leverageMultiplier]);
  const minCollateral = marketData.minCollateral ?? 0n;
  const belowMinimum =
    notionalForCalc > 0n &&
    minCollateral > 0n &&
    ((requiredCollateralBN !== null && requiredCollateralBN < minCollateral) ||
      (lpCollateralRequired !== null && lpCollateralRequired < minCollateral));
  // The settlement cap on the buyer's payout: Utils caps it at swap.poolCollateralBacking, which is
  // what lpCollateralRequired above already mirrors for the E503 gate. Net of the protocol fee,
  // which is taken at entry and never returned, so it is a cost against any win. Floored at 0 — a
  // fee exceeding the whole backing is not a negative ceiling.
  const maxProfit =
    lpCollateralRequired !== null && protocolFeeAmount !== null
      ? lpCollateralRequired > protocolFeeAmount
        ? lpCollateralRequired - protocolFeeAmount
        : 0n
      : null;

  // The leverage buySwap actually grants: notional over the buyer collateral the contract quoted for
  // it, so the live rate, pool fee and the larger-of-twin collateral quote are all already in it.
  // Gated on quoteIsFresh so the ratio never mixes a collateral figure solved for a different notional.
  const effectiveLeverage =
    quoteIsFresh && notionalForCalc > 0n && requiredCollateralBN !== null && requiredCollateralBN > 0n
      ? Number(notionalForCalc) / Number(requiredCollateralBN)
      : null;

  const minNotionalDisplay =
    minNotionalBaseUnits !== null && decimalsReady
      ? new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(
          Number(formatUnits(minNotionalBaseUnits, swapTokenDecimalsNum)),
        )
      : null;

  // ---- Total-denominated input -------------------------------------------------------------
  // The rate buySwap sizes collateral off, held fixed for the estimate. undefined until every leg
  // resolves — including the fee — so the total control waits rather than quoting off a rate that
  // is missing a term. It gates totalModeReady, which withholds the bounds and the inverse for the
  // extra read on a fresh widget; that is the price of not shipping a seed that can be an order of
  // magnitude out. It does NOT gate the ⇅, which is never disabled (see the toggle) — so total mode
  // is reachable while this is undefined, and the re-seed effect below is what makes an amount
  // committed in that window solve once the reads land.
  const estimateCollateralRateWad = useMemo<bigint | undefined>(() => {
    // The fee at the current size when there is one, else the dust-floor reading. Never `?? 0n`:
    // a zero stands in for "no fee", and the fee can be several times the base rate.
    const seasonedFee = utilFee ?? seedUtilFee;
    if (collateralBaseRateValue === undefined || riskPremiumLoading || seasonedFee === undefined) return undefined;
    return effectiveRateWad(collateralBaseRateValue) + seasonedFee + riskPremiumWad;
  }, [collateralBaseRateValue, utilFee, seedUtilFee, riskPremiumWad, riskPremiumLoading]);

  // The same rate at the BOTTOM of the range — used ONLY for minTotalSize, never for a quote, and
  // the mirror of maxCollateralRateWad below. `estimateCollateralRateWad` prices the fee at the size
  // currently selected, which is right for converting that size and wrong for a bound: on a large
  // selected position the fee is far above the one a dust-floor position pays, so the floor read
  // high — and applyTotalTarget raises anything under the floor ONTO it, silently upsizing a
  // perfectly valid smaller spend. `seedUtilFee` is read at `seedNotional`, which is `minNotionalSize`
  // — the very notional this bound converts — so the floor is priced at the fee its own size pays,
  // independently of the current position. Same fallback as the max bound: an unreadable fee leaves
  // the bound exactly as good as it was rather than collapsing it.
  const minCollateralRateWad = useMemo<bigint | undefined>(() => {
    if (seedUtilFee === undefined || collateralBaseRateValue === undefined || riskPremiumLoading) {
      return estimateCollateralRateWad;
    }
    return effectiveRateWad(collateralBaseRateValue) + seedUtilFee + riskPremiumWad;
  }, [estimateCollateralRateWad, seedUtilFee, collateralBaseRateValue, riskPremiumWad, riskPremiumLoading]);

  // The same rate at the top of the range — used ONLY for maxTotalSize, never for a quote. Falls
  // back to the seasoned estimate whenever the max-notional fee is not readable, so an unavailable
  // read leaves the bound exactly as good as it was before rather than collapsing it.
  const maxCollateralRateWad = useMemo<bigint | undefined>(() => {
    if (maxUtilFee === undefined || collateralBaseRateValue === undefined || riskPremiumLoading) {
      return estimateCollateralRateWad;
    }
    return effectiveRateWad(collateralBaseRateValue) + maxUtilFee + riskPremiumWad;
  }, [estimateCollateralRateWad, maxUtilFee, collateralBaseRateValue, riskPremiumWad, riskPremiumLoading]);

  const totalModeReady =
    estimateCollateralRateWad !== undefined &&
    protocolFeeRateRawForTotal !== undefined &&
    !!marketData.swapTerm &&
    !!marketData.leverageMultiplier &&
    decimalsReady;

  // Number.toString() goes exponential below 1e-6, and `notionalForCalc` parseUnits's this string
  // during render with no try/catch — an exponential string would throw the whole widget into its
  // error boundary. toFixed keeps it positional; trailing zeros are trimmed so the display and the
  // `notionalPending` string compare both stay canonical.
  const toAmountString = useCallback(
    (whole: number): string => {
      if (!Number.isFinite(whole) || whole <= 0) return "0";
      // toFixed returns exponential notation at >= 1e21 whatever the digit argument, and parseUnits
      // rejects that. Above the cliff the fraction is already below float resolution, so taking the
      // integer part loses nothing real.
      if (whole >= 1e21) return BigInt(Math.trunc(whole)).toString();
      const fixed = whole.toFixed(swapTokenDecimalsNum);
      return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
    },
    [swapTokenDecimalsNum],
  );

  // Whole-token helpers between the two denominations, at the fixed rate above. Number.toString()
  // goes exponential below 1e-6, which parseUnits rejects — so a tiny typed amount would throw
  // rather than simply clamping. toFixed(decimals) keeps it positional, and both guard anyway.
  const toBaseUnits = (whole: number): bigint | null => {
    try {
      return parseUnits(whole.toFixed(swapTokenDecimalsNum), swapTokenDecimalsNum);
    } catch {
      return null;
    }
  };

  // One base unit in whole-token terms — the finest amount the token itself can express. Falls back
  // to a cent only while `decimals` is still loading, where nothing reads it anyway.
  const tokenStep = decimalsReady ? 10 ** -swapTokenDecimalsNum : 0.01;

  // Quantize a spend bound at the TOKEN's precision, not at cents. These are collateral-token units:
  // on an 18-decimal token a cent is a material amount, so ceiling a 0.001 WETH floor up to 0.01
  // would clamp every valid spend under a cent onto a position ten times the size (applyTotalTarget
  // raises anything below the floor onto it), and flooring the cap down would discard real capacity.
  // Still rounds away from the range it bounds — up for the floor, down for the cap — so neither end
  // sits a hair outside the notional range it came from. Past 2^53 base units the step is finer than
  // the value's own float ulp and there is nothing left to round, so the amount passes through; the
  // notional-side clamps in applyTotalTarget are what actually keep the solved size in range.
  const quantizeSpendBound = (whole: number, dir: "ceil" | "floor"): number => {
    if (!(whole > 0) || !decimalsReady) return 0;
    const scale = 10 ** swapTokenDecimalsNum;
    const scaled = whole * scale;
    if (!Number.isFinite(scaled) || scaled > Number.MAX_SAFE_INTEGER) return whole;
    return (dir === "ceil" ? Math.ceil(scaled) : Math.floor(scaled)) / scale;
  };

  // `rateWad` defaults to the seasoned rate — right for converting the size the user is already on,
  // where `utilFee` is the live fee at that very size. The max bound passes its own rate instead.
  const totalForNotional = (notionalWhole: number, rateWad = estimateCollateralRateWad): number => {
    if (!totalModeReady || rateWad === undefined || !(notionalWhole > 0)) return 0;
    const notionalBase = toBaseUnits(notionalWhole);
    if (notionalBase === null) return 0;
    const total = estimateTotalRequired(
      notionalBase,
      rateWad,
      marketData.swapTerm,
      marketData.leverageMultiplier,
      marketData.liquidationIncentive ?? 0n,
      // Defined here: totalModeReady gates on the raw read being present.
      protocolFeeRateWad ?? 0n,
    );
    return Number(formatUnits(total, swapTokenDecimalsNum));
  };

  const notionalForTotal = (totalWhole: number): number => {
    if (!totalModeReady || !(totalWhole > 0)) return 0;
    const totalBase = toBaseUnits(totalWhole);
    if (totalBase === null) return 0;
    const notional = estimateNotionalForTotal(
      totalBase,
      estimateCollateralRateWad as bigint,
      marketData.swapTerm,
      marketData.leverageMultiplier,
      marketData.liquidationIncentive ?? 0n,
      protocolFeeRateWad ?? 0n,
    );
    return Number(formatUnits(notional, swapTokenDecimalsNum));
  };

  // Spend bounds are the forward map of the notional bounds, so the slider's left end is literally
  // the E503 floor expressed as what the buyer pays. Ceil the floor / floor the cap (at the token's
  // own precision — see quantizeSpendBound) so neither end can sit a hair outside the notional range
  // it came from. Each end is priced at the fee ITS OWN size pays, never at the fee of whatever size
  // happens to be selected — see minCollateralRateWad / maxCollateralRateWad.
  const minTotalSize = useMemo(() => {
    return quantizeSpendBound(totalForNotional(minNotionalSize, minCollateralRateWad), "ceil");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    minNotionalSize,
    totalModeReady,
    minCollateralRateWad,
    protocolFeeRateWad,
    marketData.liquidationIncentive,
    swapTokenDecimalsNum,
  ]);

  // Priced at the saturated fee a max-size position actually pays, not the dust-floor fee the rest of
  // the estimate runs on — see `maxUtilFee`. This is what makes the right-hand stop reachable: the
  // inverse below is still taken at the seasoned rate, so it solves ABOVE maxNotionalSize and clamps
  // onto it, landing the seed exactly where the bound was priced.
  const maxTotalSize = useMemo(() => {
    return quantizeSpendBound(totalForNotional(maxNotionalSize, maxCollateralRateWad), "floor");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    maxNotionalSize,
    totalModeReady,
    maxCollateralRateWad,
    protocolFeeRateWad,
    marketData.liquidationIncentive,
    swapTokenDecimalsNum,
  ]);

  // Commit a spend: clamp it to the spend bounds, solve for the notional, then clamp THAT to the
  // notional bounds as well. Without the second clamp the [min,max] effect above would rewrite the
  // notional behind the target's back and the refinement below would push it straight back out.
  const applyTotalTarget = (rawTotal: number) => {
    if (!Number.isFinite(rawTotal) || rawTotal <= 0) {
      setTotalTarget("0");
      setNotionalSize("0");
      setRefinePasses(0);
      setSolveFailed(false);
      refinePrevRef.current = null;
      return;
    }
    let target = rawTotal;
    if (maxTotalSize > 0 && target > maxTotalSize) target = maxTotalSize;
    if (minTotalSize > 0 && target < minTotalSize && minTotalSize <= maxTotalSize) target = minTotalSize;
    let notional = notionalForTotal(target);
    if (maxNotionalSize > 0 && notional > maxNotionalSize) notional = maxNotionalSize;
    if (notional > 0 && notional < minNotionalSize && minNotionalSize <= maxNotionalSize) notional = minNotionalSize;
    setTotalTarget(toAmountString(target));
    setNotionalSize(toAmountString(notional));
    setRefinePasses(0);
    setSolveFailed(false);
    refinePrevRef.current = null;
  };

  // What the position currently on screen ACTUALLY costs, as an exact string — the contract quote,
  // not the forward estimate. Null unless it was solved for the notional on screen: `quoteIsFresh`
  // ties totalBuyerRequired to `debouncedNotionalSize`, and the comparison here ties that to the
  // live `notionalSize` (the same one `notionalPending` makes further down). formatUnits round-trips
  // through parseUnits to the base unit, so a target seeded from this is already within tolerance
  // and the refinement converges on pass zero.
  const settledTotalString = (): string | null =>
    notionalSize === debouncedNotionalSize && totalBuyerRequired !== null && totalBuyerRequired > 0n
      ? formatUnits(totalBuyerRequired, swapTokenDecimalsNum)
      : null;

  // Switching denomination re-expresses the SAME position rather than clearing it — unlike
  // SupplyLiquidityWidget's supply/withdraw tabs, where the mode is semantic. Going back to
  // notional needs no conversion: the notional was the source of truth all along. Order state only:
  // a host with an inline edit open closes it itself (OrderWidget wraps this).
  const switchInputMode = (mode: InputMode) => {
    if (mode === inputMode) return;
    if (mode === "total") {
      // Seed from the real quote, and ONLY when it belongs to the notional on screen. The forward
      // estimate cannot be trusted here: its fee term is `utilFee`, which is keyed on
      // `debouncedNotionalSize`, so flipping mid-drag priced the spend off a size the user had
      // already left (or, before the first read lands, off the dust-floor fee). On a utilization
      // curve that is a large error, and it does not stay cosmetic — the refinement below then
      // moves the NOTIONAL onto that wrong target, silently resizing the very position the ⇅ is
      // supposed to re-express. With no fresh quote the target stays 0, which holds the refinement
      // off (`totalTargetBaseUnits <= 0n`) until the effect below seeds it from the real read. The
      // notional is untouched on either path: it was the source of truth all along.
      setTotalTarget(settledTotalString() ?? "0");
    }
    // Cleared in BOTH directions: leaving total mode has to retire the failure too, or its notice
    // survives into a mode that has no spend target to have missed.
    setRefinePasses(0);
    setSolveFailed(false);
    refinePrevRef.current = null;
    setInputMode(mode);
  };

  const totalTargetBaseUnits = useMemo<bigint>(() => {
    if (!totalModeReady || !(Number(totalTarget) > 0)) return 0n;
    try {
      return parseUnits(totalTarget, swapTokenDecimalsNum);
    } catch {
      return 0n;
    }
  }, [totalTarget, totalModeReady, swapTokenDecimalsNum]);

  // Quote is close enough to the spend the user asked for.
  const withinRefineTolerance = (quoted: bigint, target: bigint) => {
    const diff = quoted > target ? quoted - target : target - quoted;
    return diff * REFINE_TOLERANCE_RECIPROCAL <= target;
  };

  // Commit the inline edit in whichever unit is active. `numValue` is the host's edit buffer as a
  // Number (OrderWidget passes Number(editingNotionalValue)).
  const commitAmount = (numValue: number) => {
    if (isNaN(numValue) || numValue < 0) return;
    if (totalMode) {
      applyTotalTarget(numValue);
      return;
    }
    // toAmountString, not .toString(): `notionalForCalc` parseUnits's this during render with no
    // try/catch, and Number.toString() goes exponential below 1e-6. raiseToMinNotional passes a tiny
    // value straight through whenever minNotionalSize > maxNotionalSize — a routine near-full pool.
    if (numValue <= maxNotionalSize) setNotionalSize(toAmountString(raiseToMinNotional(numValue)));
  };

  // Current spread: the rate the buyer receives minus the rate they pay. The util fee and risk
  // premium are folded into whichever leg the buyer pays — the fixed leg on BUY_FIXED, where they
  // already sit inside swapRate, and the floating leg on BUY_FLOATING — matching how
  // Utils._calculatePayments splits them, so the sign reads the same in both market directions.
  // Positive means the position gains while the variable rate stays where it is.
  const currentSpreadWad = useMemo<bigint | null>(() => {
    // riskPremiumLoading, not `riskPremiumWad === undefined`: the hook never returns undefined, so
    // an unresolved premium would otherwise read as zero and quote the spread too favourably.
    if (
      referenceRateWad === undefined ||
      ownBaseRateValue === undefined ||
      utilFee === undefined ||
      riskPremiumLoading
    ) {
      return null;
    }
    const feesWad = utilFee + riskPremiumWad;
    return marketData.rateType === 0
      ? referenceRateWad - (ownBaseRateValue + feesWad)
      : ownBaseRateValue - (referenceRateWad + feesWad);
  }, [referenceRateWad, ownBaseRateValue, utilFee, riskPremiumWad, riskPremiumLoading, marketData.rateType]);

  // Slippage args for buySwap, always sent at whatever the fields currently hold — the
  // Advanced disclosure is presentation only, so a buyer who never opens it is still
  // protected at the defaults.
  //
  // 1 bps = 0.01% = 1e14 in WAD. parseFloat tolerates "50", "12.5", "" — empty/invalid
  // collapses to that bound's "off" sentinel (rateBound = type(int256).max, maxMarkup = 0,
  // maxTotalIn = type(uint256).max), which is the only way to submit unprotected.
  const MAX_INT256 = maxInt256;
  const bpsToWad = (bps: string): bigint | null => {
    if (!bps || bps.trim() === "") return null;
    const n = parseFloat(bps);
    if (!Number.isFinite(n) || n < 0) return null;
    return BigInt(Math.round(n * 1e14));
  };

  const rateSlippageWad = bpsToWad(rateSlippageBps);
  const feeSlippageWad = bpsToWad(feeSlippageBps);
  const totalInSlippageWad = bpsToWad(totalInSlippageBps);

  // BUY_FIXED: rateBound caps swapRate above current quote.
  //   rateBound = liveSwapRate + slippage
  // BUY_FLOATING: rateBound floors this market's own baseRate below current quote.
  //   rateBound = baseRate - slippage (can be negative; int256 is fine)
  const rateBoundArg: bigint = (() => {
    if (rateSlippageWad === null) return MAX_INT256;
    if (market.rateType === 0) {
      if (liveSwapRateWad === undefined) return MAX_INT256;
      return (liveSwapRateWad as bigint) + rateSlippageWad;
    }
    if (ownBaseRateValue === undefined) return MAX_INT256;
    return ownBaseRateValue - rateSlippageWad;
  })();

  // maxMarkup is only meaningful for BUY_FLOATING (for BUY_FIXED, rateBound on swapRate
  // already bounds fees end-to-end). Sentinel 0 = disabled.
  const maxMarkupArg: bigint = (() => {
    if (market.rateType === 0) return 0n;
    if (feeSlippageWad === null) return 0n;
    const currentMarkup = (utilFee ?? 0n) + (riskPremiumWad ?? 0n);
    return currentMarkup + feeSlippageWad;
  })();

  // maxTotalIn caps the tokens actually pulled from the buyer (collateral + protocol fee +
  // liquidation bounty). Required because the contract sizes collateral off abs(baseRate),
  // so rateBound alone doesn't bound spend — a favorable rate-bound check can still inflate
  // the posted collateral (see SwapCore.buySwap NatSpec). Cap = totalBuyerRequired padded by
  // the dedicated total-cost tolerance. When disabled (field cleared) fall back to the
  // no-cap sentinel, matching the rateBound/maxMarkup "off" behavior.
  const maxTotalInArg: bigint = (() => {
    if (totalInSlippageWad === null || totalBuyerRequired === null) return maxUint256;
    return (totalBuyerRequired * (WAD_OW + totalInSlippageWad)) / WAD_OW;
  })();

  // The allowance a buy needs: up to the cap (anything beyond it fails loud with E513), or the
  // expected total when there is no cap. Only the threshold for `requiresApproval`, i.e. whether
  // Approve is offered: approveMax always approves maxUint256, never this amount.
  const approvalAmount = maxTotalInArg === maxUint256 ? (totalBuyerRequired ?? undefined) : maxTotalInArg;

  // Advanced UI helpers — preview the resolved bound as a percent for the user.
  const formatPctSigned = (wad: bigint | undefined): string => {
    if (wad === undefined) return "--";
    const sign = wad < 0n ? -1 : 1;
    const abs = wad < 0n ? -wad : wad;
    return `${sign < 0 ? "-" : ""}${(Number(abs) / 1e16).toFixed(2)}%`;
  };
  const rateBoundPreview = rateSlippageWad !== null ? formatPctSigned(rateBoundArg) : null;
  const markupBoundPreview = market.rateType === 1 && feeSlippageWad !== null ? formatPctSigned(maxMarkupArg) : null;

  // Token-denominated preview of the total-cost cap (maxTotalIn). Only meaningful once both
  // the tolerance and the underlying collateral total have resolved.
  const maxTotalInPreview = (() => {
    if (totalInSlippageWad === null || totalBuyerRequired === null || !decimalsReady) return null;
    return new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(
      Number(formatUnits(maxTotalInArg, swapTokenDecimalsNum)),
    );
  })();

  // A tolerance is set but the quote it anchors to hasn't arrived: we'd silently fall back to
  // the "off" sentinel and submit unprotected. Disable the button in that window to fail loud.
  // No longer gated on `showAdvanced` — the bounds are always sent, so the window always matters.
  const slippageQuoteMissing =
    (rateSlippageWad !== null &&
      (market.rateType === 0 ? liveSwapRateWad === undefined : ownBaseRateValue === undefined)) ||
    // riskPremiumLoading, not `riskPremiumWad === undefined` — the hook never returns undefined,
    // so that arm was dead and a still-loading premium read as 0. maxMarkupArg is built from
    // these two, and an understated markup submits a bound the tx then breaches (E511).
    (market.rateType === 1 && feeSlippageWad !== null && (utilFee === undefined || riskPremiumLoading)) ||
    (totalInSlippageWad !== null && totalBuyerRequired === null);

  // Every quote-derived input — required collateral, maxTotalIn, the approval sizing and the
  // displayed cost — is computed off the DEBOUNCED notional, so the tx must be sized off it too:
  // a type-then-click inside the debounce window otherwise sends a larger notional than the caps
  // and allowance were sized for (E513 / a transferFrom over the approval). Block submit until the
  // live input has settled into the debounced value.
  // String compare, not Number(): the solved notionals carry fractions, and past ~15 significant
  // digits two genuinely different base-unit amounts collapse to the same float — which would
  // report "settled" against a stale debounced value, the exact E513 hazard described above. Safe
  // however a writer spells the number: the debounce copies `notionalSize` verbatim, so both sides
  // are the same string once settled. (The refinement's `nextString === notionalSize` check does NOT
  // get that for free — it compares a toAmountString output against whatever last wrote the state,
  // so it can miss a no-op step spelled differently. Erring that way costs a pass, not a size.)
  const notionalPending = notionalSize !== debouncedNotionalSize;

  // The other half of switchInputMode: total mode entered while the quote was in flight left the
  // target at 0 on purpose. Seed it the moment the read for THIS notional lands, so the spend
  // recorded is the one the position on screen actually costs and the notional never moves to meet
  // a number measured at a different size. Runs once — the `> 0` guard closes behind it.
  useEffect(() => {
    if (inputMode !== "total" || notionalPending) return;
    if (!(Number(notionalSize) > 0) || Number(totalTarget) > 0) return;
    if (totalBuyerRequired === null || totalBuyerRequired <= 0n) return;
    setTotalTarget(formatUnits(totalBuyerRequired, swapTokenDecimalsNum));
  }, [inputMode, notionalPending, notionalSize, totalTarget, totalBuyerRequired, swapTokenDecimalsNum]);

  // The ⇅ is deliberately never disabled, so total mode is reachable before the estimate resolves,
  // and a commit in that window runs applyTotalTarget with no rate to invert against: it keeps the
  // typed target and writes a ZERO notional. The refinement below exits at `notionalForCalc <= 0n`
  // and nothing else re-derives the size, so that order sat unsubmittable forever — the only escape
  // was retyping the very same number. Seed the retained target once the reads land. Deliberately
  // this rather than gating the commit: switching and typing before the estimate resolves is the
  // documented behaviour of the toggle, and a control that silently swallows a keystroke is worse
  // than one that acts on it a beat late.
  //
  // Cannot loop. Both writes are idempotent — applyTotalTarget's clamp of an already-clamped target
  // is a fixed point, and toAmountString is a fixed point on its own output — so a re-seed that
  // still cannot produce a notional leaves both deps unchanged and React does not re-run it.
  useEffect(() => {
    if (inputMode !== "total" || !totalModeReady) return;
    if (!(Number(totalTarget) > 0) || Number(notionalSize) > 0) return;
    applyTotalTarget(Number(totalTarget));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputMode, totalModeReady, totalTarget, notionalSize]);

  // Total mode adds a second async hop on top of the debounce: the first solve uses the util fee at
  // the PREVIOUS notional, and the fee moves with the size being solved for, so the quote can land
  // off the target. Nudge the notional by a secant step against the real quote — total(N) is very
  // nearly proportional to N, so each pass cuts the error by roughly 20×.
  useEffect(() => {
    if (inputMode !== "total" || !totalModeReady) return;
    if (notionalPending || isRequiredCollateralLoading) return;
    if (totalTargetBaseUnits <= 0n) return;
    if (totalBuyerRequired === null || totalBuyerRequired <= 0n || notionalForCalc <= 0n) return;

    if (withinRefineTolerance(totalBuyerRequired, totalTargetBaseUnits)) {
      // Hand the budget back. The quote moves with the market, so a converged solve can drift out
      // of tolerance later through no act of the user's; without this reset those market-driven
      // corrections spend the same three passes and the solve then fails for want of a pass.
      if (refinePasses !== 0) setRefinePasses(0);
      if (solveFailed) setSolveFailed(false);
      // A later drift is a fresh episode against a moved curve; the pair recorded here belongs to
      // the old one. Drop it so that correction starts from the damped seed step.
      refinePrevRef.current = null;
      return;
    }
    if (refinePasses >= MAX_REFINE_PASSES) {
      if (!solveFailed) setSolveFailed(true);
      return;
    }

    // totalBuyerRequired is null unless it was solved for this exact notional (quoteIsFresh), so the
    // ratio below is a true secant step rather than a division by someone else's quote.
    //
    // No runaway guard here. A far-off step means the SEED was far off, not that the inputs are
    // inconsistent. The guard that used to stop here treated a bad seed as fatal and, worse,
    // recorded it as a finished solve — which is what released the submit gate.
    //
    // The step is the target/quote ratio taken to a fitted power, not the ratio itself. total(N) is
    // SUPERLINEAR — the utilization fee grows with the very size being solved for — so the plain
    // ratio overshoots by roughly the fee's own growth and the iteration oscillates instead of
    // converging: +100% / −42% / +50% / −28% on an ask for half the book, contracting only ~1.2× a
    // pass, which no pass budget rescues (5→40 passes moved mid-range blocking 41%→18%). Locally the
    // curve is a power law total ≈ C·Nᵖ, so the step that lands is ratio^(1/p), with p read off the
    // previous pass's two points. On a flat fee curve p is 1 and this is exactly the old step.
    const prevPoint = refinePrevRef.current;
    refinePrevRef.current = { notional: notionalForCalc, quote: totalBuyerRequired };

    let exponent = SEED_STEP_EXPONENT;
    if (prevPoint && prevPoint.notional !== notionalForCalc && prevPoint.quote !== totalBuyerRequired) {
      // Ratios of ratios: Number() past 2^53 costs absolute precision, but these only ever need
      // relative precision, which a double keeps to ~15 significant digits at any magnitude.
      const fitted =
        Math.log(Number(totalBuyerRequired) / Number(prevPoint.quote)) /
        Math.log(Number(notionalForCalc) / Number(prevPoint.notional));
      if (Number.isFinite(fitted) && fitted > MIN_FIT_EXPONENT) {
        exponent = 1 / Math.min(fitted, MAX_FIT_EXPONENT);
      }
    }
    const factor = Math.pow(Number(totalTargetBaseUnits) / Number(totalBuyerRequired), exponent);
    const stepped =
      Number.isFinite(factor) && factor > 0
        ? (notionalForCalc * BigInt(Math.max(1, Math.round(factor * STEP_FACTOR_SCALE)))) / BigInt(STEP_FACTOR_SCALE)
        : // Doubles gave out (an absurd ratio, or a quote so small the division blew up). The plain
          // ratio is all-bigint and always yields something; a bad step here costs a pass, not a size.
          (notionalForCalc * totalTargetBaseUnits) / totalBuyerRequired;
    let next = Number(formatUnits(stepped, swapTokenDecimalsNum));
    if (maxNotionalSize > 0 && next > maxNotionalSize) next = maxNotionalSize;
    if (next > 0 && next < minNotionalSize && minNotionalSize <= maxNotionalSize) next = minNotionalSize;
    const nextString = toAmountString(next);
    if (!(next > 0) || nextString === notionalSize) {
      // Pinned against a bound (where the [min,max] effect would just rewrite it straight back) or
      // already at the smallest representable step. The target is unreachable at this size, which
      // is a FAILED solve, not a finished one.
      if (!solveFailed) setSolveFailed(true);
      return;
    }
    setRefinePasses(p => p + 1);
    setNotionalSize(nextString);
  }, [
    inputMode,
    totalModeReady,
    notionalPending,
    isRequiredCollateralLoading,
    totalTargetBaseUnits,
    refinePasses,
    solveFailed,
    totalBuyerRequired,
    notionalForCalc,
    swapTokenDecimalsNum,
    maxNotionalSize,
    minNotionalSize,
    notionalSize,
    toAmountString,
  ]);

  // Blocks submit, for the same reason `notionalPending` does during the debounce: the caps and the
  // allowance are sized off a notional that is about to move.
  //
  // Keyed on CONVERGENCE ALONE — deliberately not on the pass budget. Reading an exhausted budget
  // as "settled" is what let a solve that gave up enable the Buy button while the position was
  // multiples away from the spend the user asked for. A solve that cannot reach its target leaves
  // this true and the order unsubmittable; the escape is to retype or flip back with the ⇅.
  const totalSolvePending =
    inputMode === "total" &&
    totalTargetBaseUnits > 0n &&
    (totalBuyerRequired === null || !withinRefineTolerance(totalBuyerRequired, totalTargetBaseUnits));

  // Each refinement pass rewrites the notional, so the solved figure would otherwise step through
  // the seed solve and up to MAX_REFINE_PASSES corrections in view. Hold it until it lands.
  //
  // `!solveFailed` so a solve that stopped short shows its numbers instead of spinning forever.
  // That is presentation only — submit stays blocked by `totalSolvePending`, which does not read
  // this flag.
  const notionalSolveSettling = totalMode && !solveFailed && (notionalPending || totalSolvePending);

  // The quoted total converges across those same passes, so hold it on the same condition rather
  // than letting it walk toward the target a pass at a time. Covers the plain read in notional mode
  // too — the panel had its own "..." for that.
  //
  // `totalBuyerRequired === null` is the third term for a reason: useRequiredBuyerCollateral nulls
  // its result and returns WITHOUT setting isLoading when an input is missing, and utilFee goes
  // undefined on every notional change (usePreviewUtilizationFee re-keys with no placeholderData).
  // So there is a window on each change with a null total and isLoading false — and
  // formatSwapTokenAmount renders null as "0.00", which is what flashed a zero.
  // Guarded on a sized position: with no notional the total is legitimately nothing, so it should
  // read 0.00 rather than spin forever waiting for a quote that will never be requested.
  const totalRequiredSettling =
    Number(notionalSize) > 0 && (isRequiredCollateralLoading || notionalSolveSettling || totalBuyerRequired === null);

  // Total mode entered with no fresh quote: the target is deliberately 0 until the seed effect
  // above fills it in. Same hazard the comment above describes — the input panel falls back to the
  // target while the quote is in flight, so without this the placeholder would render as a flat
  // "0.00" and read as the spend. Spin instead.
  const awaitingTotalSeed = totalMode && Number(notionalSize) > 0 && !(Number(totalTarget) > 0);

  // Approvals - approve for the full amount the contract will pull (collateral + bounty + fee).
  const chainId = String(targetNetwork.id);
  const swapCoreAddress = (deployedContracts as any)[chainId]?.SwapCore?.address as `0x${string}` | undefined;
  const { requiresApproval, approveMax, isApproving, isAllowanceLoaded } = useAllowanceGate(
    market.swapToken,
    (connectedAddress as `0x${string}`) || undefined,
    swapCoreAddress,
    Number(targetNetwork.id),
    approvalAmount,
    { product: analyticsProduct, market: marketLabel(tokenSymbol, market.swapTerm, market.rateType) },
  );

  // The approval gate is sized to the total amount the contract will pull (collateral + liquidation
  // bounty + protocol fee). Not offered for a size the contract would reject anyway (E503). This is
  // the condition under which OrderWidget shows Approve in place of Buy.
  const needsApproval = Boolean(totalBuyerRequired && requiresApproval && !belowMinimum);

  // Exactly what OrderWidget's Buy button requires: its Approve branch not taken, then every term of
  // its `disabled` list. Fail closed on the allowance read (requiresApproval is false while it is in
  // flight, so a click would skip approval and die in wallet pre-flight on transferFrom) and on the
  // quote (maxTotalIn and the approval are both sized from `totalBuyerRequired`, so a click while it
  // is null or being re-read sends caps built from a quote that has already moved — E513).
  // ConnectGate's geofence, wallet and Terms checks are NOT in here; render the action inside it.
  const canSubmit =
    !needsApproval &&
    !(
      isBuying ||
      Number(notionalSize) === 0 ||
      notionalPending ||
      totalSolvePending ||
      belowMinimum ||
      slippageQuoteMissing ||
      totalBuyerRequired === null ||
      isRequiredCollateralLoading ||
      !isAllowanceLoaded
    );

  const approve = async () => {
    if (!market.swapToken || !swapCoreAddress) return;
    try {
      await approveMax();
    } catch (e) {
      console.error("Approve (modal) failed", e);
    }
  };

  // Tells a queued Safe proposal apart from a send the write refused, which also resolves with no
  // hash (no wallet, a network it could not switch to, a Safe on another chain; each toasts why). A
  // proposal is the one left when a Safe is connected on this network: the live connection the
  // transactor branches on for its Safe path, and the chain the write's network guard checks.
  const safeProposalQueued = () => {
    const { connector, chainId } = getAccount(wagmiConfig);
    return isSafeConnector(connector) && chainId === targetNetwork.id;
  };

  // Sends buySwap for the debounced notional with the current slippage bounds, then, once it is
  // mined, resets the order and stitches the optimistic position. Success UI (modal, flash, the
  // host's refresh) is the caller's: it runs on a resolved result, and not at all on undefined.
  const submit = async (): Promise<SwapOrderSubmitResult | undefined> => {
    // `decimalsReady`, never `!swapTokenDecimals`: a 0-decimal token reads as falsy there, so an
    // order that quotes, sizes and approves fine would return here and Buy would do nothing at all.
    if (!marketId || !decimalsReady || Number(debouncedNotionalSize) === 0 || notionalPending) return;

    try {
      const notional = parseUnits(debouncedNotionalSize, swapTokenDecimalsNum);

      // buySwap handles collateral transfer directly via safeTransferFrom
      const hash = await buySwapAsync(
        {
          functionName: "buySwap",
          args: [
            marketId as `0x${string}`,
            notional,
            connectedAddress as `0x${string}`,
            rateBoundArg,
            maxMarkupArg,
            maxTotalInArg,
          ] as any,
        },
        {
          analytics: {
            product: analyticsProduct,
            action: "open_swap",
            market: marketLabel(tokenSymbol, market.swapTerm, market.rateType),
          },
          // A host that hears every failure through onSubmitOutcome words it in place, so the pre-flight and
          // transactor error toasts would only repeat it. Without the option (OrderWidget) they show as before.
          ...(onSubmitOutcome ? { notifyErrors: false } : {}),
        },
      );
      // No hash: nothing executed on-chain — under a Safe, the order is a proposal waiting on the
      // other owners (the transactor's toast says so, and it may yet be rejected); otherwise the
      // write refused to send (see safeProposalQueued). Keep the order on screen and skip every
      // completed-order effect below.
      if (!hash) {
        if (onSubmitOutcome && safeProposalQueued()) onSubmitOutcome({ kind: "queued" });
        return;
      }

      setNotionalSize("0");
      // The solve belongs to the order that just filled. Left standing, its target keeps the
      // headline advertising a filled position, and `totalSolvePending` pins true against a quote
      // that is never requested for a zero notional — a spinner with no way out but user input.
      setTotalTarget("0");
      setRefinePasses(0);
      setSolveFailed(false);
      refinePrevRef.current = null;

      // Optimistically stitch the new swap into the portfolio table from the receipt's
      // SwapCreated log. The indexer query in the portfolio merges optimistic entries
      // and drops them once it sees the same swapId — so this only matters until the
      // indexer catches up (~seconds to minutes after the tx).
      let createdSwapId: string | undefined;
      // Success modal payload, from the same log. Stays undefined when the log can't be decoded so
      // the host's flow degrades to the toast + its own confirmation alone.
      let successDetails: SwapSuccessDetails | undefined;
      let swapCreatedArgs: Record<string, unknown> | undefined;
      if (publicClient && connectedAddress) {
        try {
          const receipt = await publicClient.waitForTransactionReceipt({ hash });
          const created = createdSwapFromReceipt({
            receipt,
            swapCoreAbi: (deployedContracts as any)[targetNetwork.id]?.SwapCore?.abi,
            owner: connectedAddress,
            chain: indexerChainName(targetNetwork),
          });
          if (created) {
            const a = created.args;
            swapCreatedArgs = a;
            createdSwapId = created.optimistic.swapId;
            addOptimisticSwap(created.optimistic);
            // The fixed leg the buyer locked: swapRate (all-in) when paying fixed, baseRate when
            // receiving fixed — the same choice PositionsTableWidget makes for its Fixed Rate column.
            const eventRateType = Number(a.rateType);
            successDetails = {
              swapId: String(a.swapId),
              marketName,
              rateType: eventRateType,
              notionalAmount: a.notionalAmount,
              fixedRateWad: eventRateType === 0 ? a.swapRate : a.baseRate,
              swapTermSeconds: Number(a.swapTerm),
              entryTimestamp: Number(a.entryTimestamp),
              buyerCollateral: a.buyerCollateral,
              protocolFee: a.protocolFee,
              liquidationBounty: a.liquidationBounty,
              tokenSymbol: tokenSymbol || undefined,
              tokenDecimals: swapTokenDecimalsNum,
            };
          }
        } catch (e) {
          console.warn("[useSwapOrder] optimistic swap stitch failed:", e);
        }
      }

      // Mined: the host refreshes its positions and confirms (createdSwapId is undefined when the
      // log parse failed, which is not a failed order).
      return { hash, createdSwapId, successDetails, swapCreatedArgs };
    } catch (error) {
      console.error("Failed to buy swap:", error);
      // A host that asked for the outcome shows its own copy for every failure, slippage included.
      if (onSubmitOutcome) {
        onSubmitOutcome({ kind: "failed", error });
        return;
      }
      // E510 = rateBound breach; E511 = maxMarkup breach. Custom errors surface as
      // either the name (decoded ABI path) or the 4-byte selector in the message.
      const msg = String((error as any)?.message ?? "");
      if (/\bE51[01]\b/.test(msg)) {
        notification.error("Rate moved beyond your slippage tolerance. Please retry the transaction.");
      }
    }
  };

  return {
    targetNetwork,

    // Amount, in either denomination. `notionalSize` is the source of truth in both modes.
    notionalSize,
    setNotionalSize,
    debouncedNotionalSize,
    totalMode,
    totalTarget,
    switchInputMode,
    applyTotalTarget,
    commitAmount,

    // Slippage tolerances (bps strings; cleared = that bound off).
    rateSlippageBps,
    setRateSlippageBps,
    feeSlippageBps,
    setFeeSlippageBps,
    totalInSlippageBps,
    setTotalInSlippageBps,
    sanitizeBps,

    // Raw chain reads.
    ownBaseRateValue,
    twinBaseRateValue,
    collateralBaseRateValue,
    availableLiquidity,
    swapTokenDecimalsNum,
    decimalsReady,
    tokenSymbol,
    utilFee,
    riskPremiumWad,
    riskPremiumLoading,
    // Buys revert E605 while the risk-premium oracle reports invalid. OrderWidget does not read it.
    oracleInvalid,
    referenceRateWad,
    liveSwapRateWad,
    protocolFeeRateWad,

    // Size bounds.
    minNotionalSize,
    maxNotionalSize,
    minNotionalDisplay,
    totalModeReady,
    minTotalSize,
    maxTotalSize,
    tokenStep,

    // Quote for the debounced notional.
    notionalForCalc,
    requiredCollateralBN,
    isRequiredCollateralLoading,
    quoteIsFresh,
    liquidationBounty,
    protocolFeeAmount,
    totalBuyerRequired,
    lpCollateralRequired,
    belowMinimum,
    maxProfit,
    effectiveLeverage,
    currentSpreadWad,

    // buySwap's maxTotalIn (what the wallet must hold) and the slippage bounds' previews. The other
    // buySwap args and the approval amount stay inside: only submit() and approve() send them.
    maxTotalInArg,
    rateBoundPreview,
    markupBoundPreview,
    maxTotalInPreview,
    slippageQuoteMissing,

    // Settling / solver state.
    notionalPending,
    totalSolvePending,
    solveFailed,
    notionalSolveSettling,
    totalRequiredSettling,
    awaitingTotalSeed,
    settledTotalString,

    // Approval and submit.
    isAllowanceLoaded,
    requiresApproval,
    needsApproval,
    approve,
    isApproving,
    canSubmit,
    submit,
    isBuying,
  };
};

export type SwapOrder = ReturnType<typeof useSwapOrder>;
