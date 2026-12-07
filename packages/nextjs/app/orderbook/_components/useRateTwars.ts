import { useEffect, useState } from "react";
import { API_BASE, historyBeginstamp } from "~~/utils/apiBase";

const HOUR_MS = 3600 * 1000;
export const TWAR_WINDOWS = [
  { label: "24h", ms: 24 * HOUR_MS },
  { label: "48h", ms: 48 * HOUR_MS },
  { label: "7d", ms: 7 * 24 * HOUR_MS },
] as const;

type Sample = { t: number; rate: number };
export type Twars = Record<(typeof TWAR_WINDOWS)[number]["label"], number | null>;

/**
 * Time-weighted average of `samples` over the `windowMs` before now: each sample's rate holds until
 * the next sample (the last one until now). Null when the samples don't reach back across the window.
 */
const twar = (samples: Sample[], windowMs: number, now: number): number | null => {
  const start = now - windowMs;
  if (samples.length === 0 || samples[0].t > start + HOUR_MS) return null;
  let weighted = 0;
  let total = 0;
  for (let i = 0; i < samples.length; i++) {
    const from = Math.max(samples[i].t, start);
    const to = i + 1 < samples.length ? samples[i + 1].t : now;
    if (to <= from) continue;
    weighted += samples[i].rate * (to - from);
    total += to - from;
  }
  return total > 0 ? weighted / total : null;
};

/**
 * The mean of the settled hourly rates over the `windowMs` through the latest one: each sample is the
 * rate for the hour ending at its stamp. Null unless every hour of the window is there. Keyed by hour, as
 * an hour can be stored twice.
 */
const settledAverage = (samples: Sample[], windowMs: number): number | null => {
  if (samples.length === 0) return null;
  const hours = windowMs / HOUR_MS;
  const end = samples[samples.length - 1].t;
  const byHour = new Map(samples.filter(s => s.t > end - windowMs).map(s => [s.t, s.rate]));
  return byHour.size === hours ? [...byHour.values()].reduce((sum, rate) => sum + rate, 0) / hours : null;
};

/**
 * Trailing 24h / 48h / 7d TWARs of a SwapCore market's variable (reference) rate, from the API's
 * hourly rate history: the same source as the market page's rate chart. Rates are decimal fractions.
 * `settledHourly` is for a funding source, whose rows are each a settled hour's rate stamped at its
 * settlement: the TWARs are then the means of the last 24 / 48 / 168 of them.
 */
export const useRateTwars = (marketId: string | undefined, settledHourly = false) => {
  const [twars, setTwars] = useState<Twars | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!marketId) return;
    let cancelled = false;
    const load = async () => {
      try {
        const url = new URL(`${API_BASE}/historical_swap_rates`);
        url.searchParams.append("market_id", marketId);
        // One extra hour so the oldest sample covers the start of the 7d window.
        url.searchParams.append("beginstamp", historyBeginstamp(7 * 24 * HOUR_MS + HOUR_MS, "1h"));
        url.searchParams.append("network", "base");
        url.searchParams.append("timeframe", "1h");
        const res = await fetch(url.toString());
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body: { data?: { timestamp: string; reference_rate: number | null }[] } = await res.json();
        const samples = (body.data ?? [])
          .filter(r => typeof r.reference_rate === "number" && Number.isFinite(r.reference_rate))
          .map(r => ({ t: Date.parse(r.timestamp), rate: r.reference_rate as number }))
          .sort((a, b) => a.t - b.t);
        const now = Date.now();
        const result = Object.fromEntries(
          TWAR_WINDOWS.map(w => [w.label, settledHourly ? settledAverage(samples, w.ms) : twar(samples, w.ms, now)]),
        ) as Twars;
        if (!cancelled) {
          setTwars(result);
          setError(false);
        }
      } catch {
        if (!cancelled) setError(true);
      }
    };
    load();
    const id = setInterval(load, 5 * 60 * 1000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [marketId, settledHourly]);

  return { twars, error };
};
