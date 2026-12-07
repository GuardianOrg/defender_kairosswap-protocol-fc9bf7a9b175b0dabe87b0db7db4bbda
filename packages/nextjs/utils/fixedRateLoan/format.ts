import { formatUnits } from "viem";

/** WAD (1e18) → "X.XX%". */
export const formatPctWad = (wad: bigint | undefined): string => {
  if (wad === undefined) return "--";
  const sign = wad < 0n ? "-" : "";
  const abs = wad < 0n ? -wad : wad;
  return `${sign}${(Number(abs) / 1e16).toFixed(2)}%`;
};

/** Annual fraction (0.05) → "5.00%". */
export const formatPct = (rate: number | undefined): string =>
  rate === undefined || !Number.isFinite(rate) ? "--" : `${(rate * 100).toFixed(2)}%`;

/** Token base units → "1,234.56". */
export const formatTokenAmount = (value: bigint | undefined, decimals: number | undefined, maxFraction = 2): string => {
  if (value === undefined || decimals === undefined || !Number.isFinite(decimals)) return "--";
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: maxFraction }).format(
    Number(formatUnits(value, decimals)),
  );
};

export const formatUsd = (value: number | undefined): string =>
  value === undefined || !Number.isFinite(value)
    ? "--"
    : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }).format(value);

export const formatHealthFactor = (hf: number | undefined): string =>
  hf === undefined ? "--" : !Number.isFinite(hf) || hf > 100 ? "∞" : hf.toFixed(2);

/** Unix seconds → "Dec 23, 2026". */
export const formatDate = (unixSeconds: number): string =>
  new Date(unixSeconds * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });

/** Seconds until `unixSeconds`, human ("12d 4h", "3h", "expired"). */
export const formatCountdown = (unixSeconds: number, nowSeconds = Math.floor(Date.now() / 1000)): string => {
  const left = unixSeconds - nowSeconds;
  if (left <= 0) return "expired";
  const days = Math.floor(left / 86400);
  const hours = Math.floor((left % 86400) / 3600);
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h` : `${Math.max(1, Math.floor(left / 60))}m`;
};

/** Health-factor color class (DaisyUI semantic). */
export const healthFactorClass = (hf: number | undefined): string =>
  hf === undefined ? "" : hf >= 1.6 ? "text-success" : hf >= 1.25 ? "text-warning" : "text-error";
