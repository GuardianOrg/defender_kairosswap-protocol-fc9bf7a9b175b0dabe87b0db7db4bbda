/** Run: pnpm test:trade */
import { type HeldOrder, type SubmitSettled, publishSubmit, settledLock, subscribeSubmit } from "./submitBus";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

const MARKET = `0x${"97".repeat(32)}`;
const held: HeldOrder = { rate: "usdc", term: 30, amount: "100", lock: { marketId: MARKET, amount: "100" } };
const base: SubmitSettled = { rate: "usdc", term: 30, marketId: MARKET, amount: "100", next: null, filled: false };
const queued = { kind: "queued" as const, marketId: MARKET, amount: "100" };

eq("a failure clears the restored lock", settledLock(held, base), null);
eq("queued replaces it", settledLock(held, { ...base, next: queued }), queued);
eq("a fill leaves it", settledLock(held, { ...base, filled: true }), undefined);
eq("not without a lock", settledLock({ ...held, lock: null }, base), undefined);
eq(
  "not for another amount",
  settledLock({ ...held, amount: "250", lock: { marketId: MARKET, amount: "250" } }, base),
  undefined,
);
eq(
  "not for a lock on another amount",
  settledLock({ ...held, lock: { marketId: MARKET, amount: "250" } }, base),
  undefined,
);
eq(
  "not for another market",
  settledLock({ ...held, lock: { marketId: `0x${"12".repeat(32)}`, amount: "100" } }, base),
  undefined,
);
eq("not for another term", settledLock({ ...held, term: 60 }, base), undefined);
eq("not for another rate", settledLock({ ...held, rate: "usdt" }, base), undefined);
eq("not before the rate is known", settledLock({ ...held, rate: undefined }, base), undefined);
eq(
  "rate and market compare case-insensitively",
  settledLock(
    { ...held, rate: "USDC", lock: { marketId: MARKET.toUpperCase().replace("0X", "0x"), amount: "100" } },
    base,
  ),
  null,
);

const seen: SubmitSettled[] = [];
const off = subscribeSubmit(s => seen.push(s));
publishSubmit(base);
off();
publishSubmit({ ...base, amount: "5" });
eq("a subscriber hears what is published", seen.length, 1);
eq("…and nothing after unsubscribing", seen[0]?.amount, "100");
let reentrant = 0;
const offA = subscribeSubmit(() => {
  reentrant++;
  offA();
});
const offB = subscribeSubmit(() => reentrant++);
publishSubmit(base);
offB();
eq("unsubscribing during a publish still reaches every listener once", reentrant, 2);

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("All submitBus tests passed");
