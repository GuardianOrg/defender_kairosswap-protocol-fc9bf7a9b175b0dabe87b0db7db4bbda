/**
 * Run: pnpm test:trade
 */
import { type GlassChip, type GlassLock, type OrderGlass, sameOrderGlass } from "./types";
import type { PayoffQuote } from "~~/utils/trade/payoff";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = got === want;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${String(got)}, want ${String(want)}`);
};

const quote: PayoffQuote = {
  side: 0,
  notional: 42_984_000_000n,
  termSec: 2_592_000n,
  fixedLegWad: 55_600_000_000_000_000n,
  protocolFeeRateWad: 100_000_000_000_000n,
  buyerCollateral: 98_000_000n,
  bounty: 1_500_000n,
  protocolFee: 510_000n,
  totalIn: 100_010_000n,
  poolBacking: 92_000_000n,
  liqIncentiveWad: 10_000_000_000_000_000n,
  rateFloorWad: 0n,
};
const chip: GlassChip = { text: "UP · PAY FIXED", tone: "up" };
const lock: GlassLock = {
  phase: "mined",
  txHash: `0x${"ab".repeat(32)}`,
  blockNumber: 21_034_118n,
  blockTimeSec: 1_791_900_129,
  txUrl: "https://etherscan.io/tx/0xab",
  positionId: "1284",
};
const base: OrderGlass = { quote, decimals: 6, status: chip, lock, quoteAgeText: "QUOTE 14:01 UTC" };

// ── Nothing to compare against ──
eq("null previous is never the same", sameOrderGlass(null, base), false);

// ── The same values in new objects are the same: a re-report changes nothing ──
eq("identical object", sameOrderGlass(base, base), true);
eq(
  "equal values, new objects",
  sameOrderGlass(base, { ...base, quote: { ...quote }, status: { ...chip }, lock: { ...lock } }),
  true,
);
eq(
  "spinner undefined equals false",
  sameOrderGlass({ ...base, status: { ...chip, spinner: false } }, { ...base, status: { ...chip } }),
  true,
);
eq(
  "empty order on both",
  sameOrderGlass({ quote: null, status: null, lock: null }, { quote: null, status: null, lock: null }),
  true,
);

// ── Every quote field counts ──
for (const key of Object.keys(quote) as (keyof PayoffQuote)[]) {
  const value = quote[key];
  const changed = typeof value === "bigint" ? value + 1n : key === "side" ? 1 : 1n;
  eq(`quote.${key} differs`, sameOrderGlass(base, { ...base, quote: { ...quote, [key]: changed } }), false);
}
eq("rateFloorWad null vs 0", sameOrderGlass(base, { ...base, quote: { ...quote, rateFloorWad: null } }), false);
eq("quote appears", sameOrderGlass({ ...base, quote: null }, base), false);
eq("quote goes", sameOrderGlass(base, { ...base, quote: null }), false);

// ── Decimals and the quote's age ──
eq("decimals differ", sameOrderGlass(base, { ...base, decimals: 18 }), false);
eq("decimals unknown", sameOrderGlass(base, { ...base, decimals: undefined }), false);
eq("quote time differs", sameOrderGlass(base, { ...base, quoteAgeText: "QUOTE 14:02 UTC" }), false);
eq("quote time goes", sameOrderGlass(base, { ...base, quoteAgeText: undefined }), false);

// ── The chip ──
eq("chip text differs", sameOrderGlass(base, { ...base, status: { ...chip, text: "OPENING" } }), false);
eq("chip tone differs", sameOrderGlass(base, { ...base, status: { ...chip, tone: "busy" } }), false);
eq("chip spinner differs", sameOrderGlass(base, { ...base, status: { ...chip, spinner: true } }), false);
eq("chip goes", sameOrderGlass(base, { ...base, status: null }), false);

// ── The lock: each field from the receipt counts ──
eq("lock phase differs", sameOrderGlass(base, { ...base, lock: { ...lock, phase: "sending" } }), false);
eq("lock hash differs", sameOrderGlass(base, { ...base, lock: { ...lock, txHash: `0x${"cd".repeat(32)}` } }), false);
eq("lock block differs", sameOrderGlass(base, { ...base, lock: { ...lock, blockNumber: 21_034_119n } }), false);
eq("lock block arrives", sameOrderGlass({ ...base, lock: { ...lock, blockNumber: null } }, base), false);
eq("lock time arrives", sameOrderGlass({ ...base, lock: { ...lock, blockTimeSec: null } }, base), false);
eq("lock link differs", sameOrderGlass(base, { ...base, lock: { ...lock, txUrl: null } }), false);
eq("lock position differs", sameOrderGlass(base, { ...base, lock: { ...lock, positionId: "1285" } }), false);
eq("lock goes", sameOrderGlass(base, { ...base, lock: null }), false);

if (failures > 0) {
  console.error(`\n${failures} glass types test(s) FAILED`);
  process.exit(1);
}
console.log("\nAll glass types tests passed");
