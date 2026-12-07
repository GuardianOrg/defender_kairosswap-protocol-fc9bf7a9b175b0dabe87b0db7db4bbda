/**
 * Run: pnpm test:trade
 */
import { matchTyped } from "./ChoiceRow";

let failures = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = got === want;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: got ${String(got)}, want ${String(want)}`);
};

const rates = ["USDC", "USDT", "DAI"];
eq("a prefix finds its row", matchTyped(rates, "usdt", 0), 1);
eq("a prefix ignores case", matchTyped(rates, "Dai", 0), 2);
eq("one letter starts after the focused row", matchTyped(rates, "u", 0), 1);
eq("one letter again wraps round", matchTyped(rates, "u", 1), 0);
eq("a repeated letter cycles like one letter", matchTyped(rates, "uu", 1), 0);
eq("a longer query searches from the focused row itself", matchTyped(rates, "usd", 0), 0);
eq("no match", matchTyped(rates, "x", 0), -1);
eq("an empty query matches nothing", matchTyped(rates, "", 0), -1);
eq("no rows", matchTyped([], "u", 0), -1);
eq("a word inside the name matches second", matchTyped(["Aave · USDC", "Aave · USDT"], "usdt", 0), 1);
eq("accents are ignored", matchTyped(["Éuro", "USDC"], "eu", 1), 0);
eq("the whole name wins over a word inside one", matchTyped(["Aave USDC", "USDC"], "usdc", 0), 1);

if (failures) {
  console.error(`${failures} failure(s)`);
  process.exit(1);
}
console.log("all passed");
