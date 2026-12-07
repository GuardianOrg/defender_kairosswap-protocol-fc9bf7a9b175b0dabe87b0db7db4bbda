/**
 * Run: pnpm test:trade
 */
import { LEVEL_STEP_WAD, ceilTo, floorTo, todayTarget } from "./levelMath";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const a = JSON.stringify(got, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
  const b = JSON.stringify(want, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
  const ok = a === b;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${a}, want ${b}`);
};

/** x% as WAD. */
const pct = (x: number) => BigInt(Math.round(x * 10_000)) * 10n ** 12n;
const S = LEVEL_STEP_WAD;

// ── Rounding to the grid, sign-correct ──
eq("floorTo on grid", floorTo(pct(5.1), S), pct(5.1));
eq("floorTo positive", floorTo(pct(5.12), S), pct(5.1));
eq("floorTo negative", floorTo(pct(-0.12), S), pct(-0.15));
eq("ceilTo positive", ceilTo(pct(5.12), S), pct(5.15));
eq("ceilTo negative", ceilTo(pct(-0.12), S), pct(-0.1));
eq("ceilTo zero", ceilTo(0n, S), 0n);

// ── The default what-if (review r7): today's rate on the grid, rounded against the side ──
eq("Up: today 5.1043% → 5.10% (rounded down)", todayTarget(0, pct(5.1043)), pct(5.1));
eq("Up: today 5.13% → 5.10%, never kinder than today", todayTarget(0, pct(5.13)), pct(5.1));
eq("Down: today 5.1043% → 5.15% (rounded up)", todayTarget(1, pct(5.1043)), pct(5.15));
eq("on the grid stays (Up)", todayTarget(0, pct(5.1)), pct(5.1));
eq("on the grid stays (Down)", todayTarget(1, pct(5.1)), pct(5.1));
eq("Up from a negative rate", todayTarget(0, pct(-0.12)), pct(-0.15));
eq("Down from a negative rate", todayTarget(1, pct(-0.12)), pct(-0.1));
for (const today of [pct(3.333), pct(5.1), pct(7.77), pct(0.01)]) {
  const up = todayTarget(0, today);
  const down = todayTarget(1, today);
  eq(`Up default at ${today} is at or under today`, up <= today, true);
  eq(`Down default at ${today} is at or over today`, down >= today, true);
  eq(`Up default at ${today} is within a step`, today - up < S, true);
  eq(`Down default at ${today} is within a step`, down - today < S, true);
  eq(`Up default at ${today} is on the grid`, up % S, 0n);
  eq(`Down default at ${today} is on the grid`, ((down % S) + S) % S, 0n);
}

if (failures > 0) {
  console.error(`\n${failures} levelMath test(s) FAILED`);
  process.exit(1);
}
console.log("\nAll levelMath tests passed");
