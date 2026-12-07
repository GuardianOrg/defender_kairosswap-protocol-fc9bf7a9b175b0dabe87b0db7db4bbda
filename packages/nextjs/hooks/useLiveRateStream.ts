import { useEffect, useRef, useState } from "react";
import { useTargetNetwork } from "~~/hooks/scaffold-eth";
import { useBaseSwapRate, useCurrentReferenceRate, useRawMarketData, useRiskPremium } from "~~/utils/swapMarkets";

/** How often the live chart re-reads the on-chain rates. Shared queries, so the header follows. */
export const LIVE_RATE_READ_MS = 12_000;
/** How often the live head advances. */
const TICK_MS = 1_000;
/** Fraction of the remaining gap to the latest on-chain read closed per tick (~95% within one read). */
const EASE_PER_TICK = 0.25;
/** Samples younger than this keep per-second resolution; older ones thin to one per THIN_BUCKET_MS. */
const FULL_RES_MS = 2 * 60 * 1000;
const THIN_BUCKET_MS = 10_000;
/** Hard cap on samples kept; the history refetch normally folds older ones into stored rows first. */
const MAX_SAMPLES = 15 * 60;

/** One per-second point on the live tail. Rates are percents (4.16 = 4.16%). */
export interface LiveRateSample {
  t: number;
  fixedRate: number | null;
  variableRate: number | null;
}

const wadToPercent = (wad: bigint | undefined): number | null => (wad === undefined ? null : Number(wad) / 1e16);

const prefersReducedMotion = () =>
  typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Keep the recent tail at full resolution and older samples at one per bucket, so the chart
 * plots a few hundred points at most even when stored history lags. Kept samples are the same
 * objects, so the chart's per-sample row cache still hits.
 */
const thin = (samples: LiveRateSample[], now: number): LiveRateSample[] => {
  const out: LiveRateSample[] = [];
  let lastBucket: number | null = null;
  for (const sample of samples) {
    // Gap samples always survive thinning, or an old outage would be drawn as a continuous line.
    if (now - sample.t < FULL_RES_MS || (sample.fixedRate === null && sample.variableRate === null)) {
      out.push(sample);
      continue;
    }
    const bucket = Math.floor(sample.t / THIN_BUCKET_MS);
    if (bucket !== lastBucket) {
      out.push(sample);
      lastBucket = bucket;
    }
  }
  return out.length > MAX_SAMPLES ? out.slice(out.length - MAX_SAMPLES) : out;
};

/** Close part of the gap to target; snap when there's no prior value or no target. */
const ease = (from: number | null, to: number | null, k: number): number | null => {
  if (to === null) return null;
  if (from === null) return to;
  return from + (to - from) * k;
};

/**
 * Live tail for the market rate chart.
 *
 * Reads the on-chain rates behind the stored history (live cumulative-index reference rate,
 * Views.getBaseRate for this market, the risk-premium oracle) every LIVE_RATE_READ_MS, and emits one sample per
 * second that eases from the last historical point toward the latest read. The motion between
 * reads is interpolation, not new data — the chart labels it accordingly.
 *
 * The fixed leg is composed exactly as the header composes it: base rate plus the premium when
 * the buyer pays fixed, minus it when they receive fixed.
 *
 * Ticks only while the tab is visible (react-query likewise pauses the reads in the background).
 * Under prefers-reduced-motion the head snaps to each read instead of easing.
 */
export const useLiveRateStream = ({
  marketId,
  enabled,
  buyerPaysFixed,
  seed,
}: {
  marketId: string;
  enabled: boolean;
  /** null when the market side is unknown: the fixed leg is then the bare base rate. */
  buyerPaysFixed: boolean | null;
  /** Last plotted historical point: the tail starts here and drops samples at or before it. */
  seed: LiveRateSample | null;
}) => {
  const { targetNetwork } = useTargetNetwork();
  // Same query key as the market page's own read, so this costs nothing extra.
  const { data: market } = useRawMarketData(marketId);

  const { referenceRateWad, error: referenceError } = useCurrentReferenceRate(
    enabled ? marketId : undefined,
    undefined,
    {
      refetchIntervalMs: LIVE_RATE_READ_MS,
    },
  );
  // This market's own base oracle — the one the stored history's base_rate samples — so the tail
  // continues the plotted series rather than drifting toward the paired market's quote.
  const { baseRate: baseRateRaw, error: baseError } = useBaseSwapRate(enabled ? marketId : undefined, {
    refetchIntervalMs: LIVE_RATE_READ_MS,
  });
  const {
    riskPremiumWad,
    oracleInvalid,
    isLoading: premiumLoading,
    error: premiumError,
  } = useRiskPremium(enabled ? market?.riskPremiumOracle : undefined, Number(targetNetwork.id), {
    refetchIntervalMs: LIVE_RATE_READ_MS,
  });

  const baseRateValue = Array.isArray(baseRateRaw) ? baseRateRaw[0] : baseRateRaw;
  // react-query keeps the last good data after a failed refetch (a reverting oracle, say), so a
  // read in error has no live value: the series stops rather than replaying a stale quote as fresh.
  const baseRateWad = !baseError && typeof baseRateValue === "bigint" ? baseRateValue : undefined;
  // useRiskPremium reports a 0 premium while its read is pending or failed (and before the market
  // read names the oracle), so hold the fixed leg back until the premium is actually known —
  // otherwise the tail would record the bare base rate as an all-in quote.
  const premiumKnown = !!market && !premiumLoading && !premiumError && !oracleInvalid;
  const fixedWad =
    baseRateWad === undefined || (buyerPaysFixed !== null && !premiumKnown)
      ? undefined
      : buyerPaysFixed === null
        ? baseRateWad
        : baseRateWad + (buyerPaysFixed ? riskPremiumWad : -riskPremiumWad);

  // Targets live in a ref so the ticker reads the latest read without restarting.
  const targetRef = useRef<{ fixedRate: number | null; variableRate: number | null }>({
    fixedRate: null,
    variableRate: null,
  });
  targetRef.current = {
    fixedRate: wadToPercent(fixedWad),
    variableRate: referenceError ? null : wadToPercent(referenceRateWad),
  };

  const [samples, setSamples] = useState<LiveRateSample[]>([]);
  const seedT = seed?.t ?? null;
  const seedRef = useRef(seed);
  seedRef.current = seed;

  // A new history load moves the seed: drop samples it now covers.
  useEffect(() => {
    if (seedT === null) return;
    setSamples(prev => prev.filter(s => s.t > seedT));
  }, [seedT]);

  useEffect(() => {
    if (!enabled) {
      setSamples([]);
      return;
    }

    let timer: ReturnType<typeof setInterval> | null = null;

    const tick = () => {
      const target = targetRef.current;
      if (target.fixedRate === null && target.variableRate === null) {
        // Both reads unavailable: close the line with one gap sample (once), so the recovered
        // tail doesn't draw straight across the outage and the chart stops showing a live head.
        setSamples(prev => {
          const last = prev[prev.length - 1];
          if (!last || (last.fixedRate === null && last.variableRate === null)) return prev;
          return thin([...prev, { t: Date.now(), fixedRate: null, variableRate: null }], Date.now());
        });
        return;
      }
      const k = prefersReducedMotion() ? 1 : EASE_PER_TICK;
      setSamples(prev => {
        const from = prev[prev.length - 1] ?? seedRef.current;
        const next: LiveRateSample = {
          t: Date.now(),
          fixedRate: ease(from?.fixedRate ?? null, target.fixedRate, k),
          variableRate: ease(from?.variableRate ?? null, target.variableRate, k),
        };
        return thin([...prev, next], next.t);
      });
    };

    const start = () => {
      if (timer === null && document.visibilityState === "visible") {
        tick();
        timer = setInterval(tick, TICK_MS);
      }
    };
    const stop = () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => (document.visibilityState === "visible" ? start() : stop());

    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled]);

  return { samples };
};
