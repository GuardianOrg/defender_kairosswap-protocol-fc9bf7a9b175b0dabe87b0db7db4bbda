/**
 * Pure demand-capture helpers: turn unmatched positions into `desired_markets` payloads,
 * aggregated per database key. No React, viem or app imports so walletPositions.test.ts can
 * load it standalone; the network side lives in desiredMarkets.ts.
 */
import type { DetectedPosition, PositionSide } from "./types";

// Dust filter: a leftover 0.000001 USDC of debt is not demand. Positions with a known USD price
// must be worth at least this; positions without one must be at least one whole token.
export const MIN_REPORT_USD = 1;

export interface DesiredMarketPayload {
  address: string;
  chainId: number;
  protocol: string;
  protocolName: string;
  marketName: string;
  side: PositionSide;
  asset: string;
  assetSymbol: string;
  assetDecimals: number;
  /** Base units as a decimal string (bigint is not JSON). */
  amountRaw: string;
  amountUsd: number | null;
  source: string;
  surface: string;
}

export type PricedPosition = DetectedPosition & { assetDecimals: number };

export interface PositionWithMatch<G = unknown> {
  position: PricedPosition;
  /** The market group this position can be fixed on, or undefined when none exists yet. */
  group: G | undefined;
}

/** The database's unique key: one row per (wallet, chain, protocol, asset, side). */
export const desiredMarketKey = (
  p: Pick<DesiredMarketPayload, "address" | "chainId" | "protocol" | "asset" | "side">,
) => `${p.address}:${p.chainId}:${p.protocol}:${p.asset}:${p.side}`.toLowerCase();

/** USD value when a price is known, else undefined. Float precision is fine for an estimate. */
export const positionUsd = (position: PricedPosition, priceUsd: number | undefined): number | undefined =>
  priceUsd === undefined ? undefined : (Number(position.amountRaw) / 10 ** position.assetDecimals) * priceUsd;

const round2 = (n: number) => Math.round(n * 100) / 100;

export const toDesiredMarketPayload = (
  address: string,
  position: PricedPosition,
  amountUsd: number | undefined,
  surface: string,
): DesiredMarketPayload => ({
  address,
  chainId: position.chainId,
  protocol: position.adapterId,
  protocolName: position.adapterName,
  marketName: position.marketName,
  side: position.side,
  asset: position.asset,
  assetSymbol: position.assetSymbol,
  assetDecimals: position.assetDecimals,
  amountRaw: position.amountRaw.toString(),
  amountUsd: amountUsd === undefined ? null : round2(amountUsd),
  source: position.source,
  surface,
});

/**
 * Fold every unmatched position into one payload per database key, summing amounts. Several
 * probes can share a key — stETH + wstETH both land on lido/WETH/yield, every Morpho USDC market
 * on morpho-blue/USDC/debt — and the server row holds one amount, so it must be the total.
 * `source` and `marketName` come from the first contributing position.
 */
export const aggregateDesiredMarkets = (
  address: string,
  entries: PositionWithMatch[],
  priceByToken: Map<string, number>,
  surface: string,
): DesiredMarketPayload[] => {
  const byKey = new Map<string, DesiredMarketPayload>();
  for (const { position, group } of entries) {
    if (group) continue;
    const payload = toDesiredMarketPayload(
      address,
      position,
      positionUsd(position, priceByToken.get(position.assetLower)),
      surface,
    );
    const existing = byKey.get(desiredMarketKey(payload));
    if (!existing) {
      byKey.set(desiredMarketKey(payload), payload);
      continue;
    }
    existing.amountRaw = (BigInt(existing.amountRaw) + BigInt(payload.amountRaw)).toString();
    existing.amountUsd =
      existing.amountUsd === null || payload.amountUsd === null ? null : round2(existing.amountUsd + payload.amountUsd);
  }
  return Array.from(byKey.values());
};

export const passesDustFilter = (payload: DesiredMarketPayload): boolean =>
  payload.amountUsd === null
    ? BigInt(payload.amountRaw) >= 10n ** BigInt(payload.assetDecimals)
    : payload.amountUsd >= MIN_REPORT_USD;
