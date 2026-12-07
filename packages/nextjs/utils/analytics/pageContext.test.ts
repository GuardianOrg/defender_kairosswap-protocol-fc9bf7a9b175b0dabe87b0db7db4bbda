/**
 * Regression guard for the analytics privacy helpers. No test framework is configured in this
 * package, so this runs directly via tsx: `pnpm test:analytics` (from packages/nextjs). Exits non-zero
 * on the first failure so it's CI-usable.
 *
 * The property that matters most: nothing that leaves the browser can carry a wallet address, tx
 * hash, market id, referral id or query string.
 */
import {
  type ProductLine,
  classifyTxError,
  cleanMarket,
  enabledToken,
  landingUtms,
  marketLabel,
  navItemFromHref,
  nextFlow,
  pageTemplate,
  productLineFor,
  scrubProps,
  shouldAskConsent,
  termValue,
  tokenValue,
  trackingAllowed,
  walletName,
} from "./pageContext";

let failures = 0;
const eq = (label: string, got: unknown, want: unknown) => {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  const ok = g === w;
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}  got=${g} want=${w}`);
};

const WALLET = "0x616074f143306b4CeFe272E546f73044e85C6d6d";
const MARKET_ID = "0xa2642747404294d3a1fbde13d151c2462ee9a8adbc6dfa0b5e45c438af088743";

console.log("--- pageTemplate ---");
eq("root", pageTemplate("/"), "/");
eq("static route", pageTemplate("/markets"), "/markets");
eq("market id via params", pageTemplate(`/market/${MARKET_ID}`, { marketId: MARKET_ID }), "/market/[marketId]");
eq("portfolio address via params", pageTemplate(`/portfolio/${WALLET}`, { address: WALLET }), "/portfolio/[address]");
eq("hex segment without params", pageTemplate(`/portfolio/${WALLET}`), "/portfolio/[id]");
eq("tx hash route", pageTemplate(`/blockexplorer/transaction/${MARKET_ID}`), "/blockexplorer/transaction/[id]");
eq("blog slug", pageTemplate("/blog/how-kairos-works", { slug: "how-kairos-works" }), "/blog/[slug]");
eq("query string dropped", pageTemplate("/carry?asset=USDT&amount=10000"), "/carry");
eq("guided trade step dropped", pageTemplate("/get-started?rate=usdc&term=30&step=review"), "/get-started");
eq("trailing slash", pageTemplate("/learn/"), "/learn");
eq("catch-all collapses", pageTemplate("/docs/a/b", { path: ["a", "b"] }), "/docs/[path]");

console.log("--- productLineFor ---");
eq("home", productLineFor("/"), "home");
eq("markets list", productLineFor("/markets"), "markets");
eq("market page", productLineFor("/market/[marketId]"), "markets");
eq("market page, earn view", productLineFor("/market/[marketId]", "earn"), "earn");
eq("legacy predictions", productLineFor("/market/predictions"), "predict");
eq("legacy market home", productLineFor("/market/home"), "internal");
eq("borrow", productLineFor("/borrow"), "borrow_fixed");
eq("guided trade", productLineFor("/get-started"), "get_started");
eq("get-started prefix is a whole segment", productLineFor("/get-started-x"), "other");
eq("fix-rate", productLineFor("/fix-rate"), "fixed_rates");
eq("order book", productLineFor("/orderbook"), "orderbook");
eq("order book predict cards", productLineFor("/orderbook/predict"), "predict");
eq("predict", productLineFor("/predict"), "predict");
eq("legacy order book tool", productLineFor("/tools/orderbook"), "internal");
eq("portfolio", productLineFor("/portfolio/[address]"), "portfolio");
eq("learn", productLineFor("/learn"), "content");
eq("tools", productLineFor("/tools/oracles-v2"), "internal");
eq("unknown", productLineFor("/somewhere"), "other");
eq("prefix is a whole segment", productLineFor("/earnings"), "other");

console.log("--- marketLabel ---");
eq("fixed side", marketLabel("USDC", 30n * 86_400n, 0), "USDC 30d Fixed");
eq("variable side", marketLabel("usdt", 86_400, 1), "USDT 1d Variable");
eq("loading", marketLabel(undefined, undefined, undefined), "? ? ?");
eq("hostile symbol", marketLabel(WALLET, 86_400, 0), "Other 1d Fixed");

console.log("--- cleanMarket ---");
eq("loaded label", cleanMarket("USDT 90d Fixed"), "USDT 90d Fixed");
eq("still loading", cleanMarket("? 90d Fixed"), undefined);
eq("nothing loaded", cleanMarket(marketLabel(undefined, undefined, undefined)), undefined);
eq("missing", cleanMarket(undefined), undefined);
eq("empty", cleanMarket(""), undefined);

console.log("--- termValue / tokenValue ---");
eq("30 days", termValue(30 * 86_400), "30d");
eq("string seconds", termValue("7776000"), "90d");
eq("bigint seconds", termValue(7_776_000n), "90d");
eq("rounds to the nearest day", termValue(30 * 86_400 - 3_600), "30d");
eq("ticker", tokenValue("USDT"), "usdt");
eq("not a ticker", tokenValue(WALLET), "other");
eq("missing", tokenValue(undefined), "other");

console.log("--- navItemFromHref ---");
const ORIGIN = "https://kairosswap.com";
eq("internal", navItemFromHref("/predict", ORIGIN), "/predict");
eq("internal absolute", navItemFromHref(`${ORIGIN}/earn?x=1`, ORIGIN), "/earn");
eq("external host only", navItemFromHref(`https://etherscan.io/address/${WALLET}`, ORIGIN), "etherscan.io");
eq("internal address path", navItemFromHref(`/portfolio/${WALLET}`, ORIGIN), "/portfolio/[id]");

console.log("--- scrubProps ---");
eq(
  "redacts addresses, hashes and query strings; keeps the rest",
  scrubProps({ a: WALLET, b: MARKET_ID, c: "/borrow?amount=5", d: "USDC 30d Fixed", e: 3, f: true, g: undefined }),
  { a: "[redacted]", b: "[redacted]", c: "[redacted]", d: "USDC 30d Fixed", e: 3, f: true },
);

console.log("--- landingUtms ---");
eq("plain tags lower-cased", landingUtms("?utm_source=Twitter&utm_campaign=launch_v1"), {
  utm_source: "twitter",
  utm_campaign: "launch_v1",
});
eq("address in a tag", landingUtms(`?utm_source=${WALLET}`), { utm_source: "other" });
eq("referral id is not a UTM", landingUtms("?rid=MJK7CPLn"), {});

console.log("--- enabledToken ---");
eq("unset", enabledToken(undefined), undefined);
eq("empty", enabledToken(""), undefined);
eq("whitespace", enabledToken("  "), undefined);
eq("zero disables", enabledToken("0"), undefined);
eq("zero with spaces", enabledToken(" 0 "), undefined);
eq("real token", enabledToken("abc123"), "abc123");
eq("trimmed", enabledToken(" abc123\n"), "abc123");

console.log("--- nextFlow ---");
const at = (page: string, productLine: ProductLine) => ({ src: null, handoff: null, current: null, page, productLine });
const MARKET_PAGE = "/market/[marketId]";
eq("product page starts its own journey", nextFlow(at("/predict", "predict")), "predict");
eq("guided trade starts its own journey", nextFlow(at("/get-started", "get_started")), "get_started");
eq(
  "guided trade honours a src hand-off",
  nextFlow({ ...at("/get-started", "get_started"), src: "predict" }),
  "predict",
);
eq("get_started is a known src", nextFlow({ ...at("/borrow", "borrow_fixed"), src: "get_started" }), "get_started");
eq(
  "market page from the guided trade",
  nextFlow({ ...at(MARKET_PAGE, "markets"), handoff: "get_started" }),
  "get_started",
);
eq(
  "portfolio keeps the get_started journey",
  nextFlow({ ...at("/portfolio/[address]", "portfolio"), current: "get_started" }),
  "get_started",
);
eq("markets list starts its own journey", nextFlow(at("/markets", "markets")), "markets");
eq("bet starts its own journey", nextFlow(at("/predict", "bet")), "bet");
eq("carry hand-off to /borrow", nextFlow({ ...at("/borrow", "borrow_fixed"), handoff: "carry" }), "carry");
eq("src param wins", nextFlow({ ...at("/borrow", "borrow_fixed"), src: "carry", handoff: "markets" }), "carry");
eq("unknown src ignored", nextFlow({ ...at("/borrow", "borrow_fixed"), src: "0xabc" }), "borrow_fixed");
eq("portfolio keeps the journey", nextFlow({ ...at("/portfolio/[address]", "portfolio"), current: "carry" }), "carry");
eq("content with no journey", nextFlow(at("/learn", "content")), "none");
eq("market page, direct landing", nextFlow(at(MARKET_PAGE, "markets")), "none");
eq("market page, earn view, direct landing", nextFlow(at(MARKET_PAGE, "earn")), "none");
eq("market page from the markets list", nextFlow({ ...at(MARKET_PAGE, "markets"), handoff: "markets" }), "markets");
eq("market page from the earn list", nextFlow({ ...at(MARKET_PAGE, "earn"), handoff: "earn" }), "earn");
eq("market page from the home rates board", nextFlow({ ...at(MARKET_PAGE, "markets"), handoff: "home" }), "home");
eq("market page keeps the carry journey", nextFlow({ ...at(MARKET_PAGE, "markets"), current: "carry" }), "carry");
eq("market page with src", nextFlow({ ...at(MARKET_PAGE, "markets"), src: "carry", current: "home" }), "carry");
eq("market page without params", nextFlow(at("/market/[id]", "markets")), "none");

console.log("--- classifyTxError ---");
eq("receipt reverted", classifyTxError(new Error("x"), true), "reverted");
eq("viem rejection by name", classifyTxError({ name: "UserRejectedRequestError" }), "user_rejected");
eq("EIP-1193 4001 in cause", classifyTxError({ message: "fail", cause: { code: 4001 } }), "user_rejected");
eq("wallet text", classifyTxError(new Error("User denied transaction signature.")), "user_rejected");
eq("simulation revert", classifyTxError({ shortMessage: "The contract function reverted." }), "reverted");
eq("viem rejection text", classifyTxError({ shortMessage: "User rejected the request." }), "user_rejected");
eq(
  "Ledger",
  classifyTxError(new Error("Ledger device: Condition of use not satisfied (denied by the user?) (0x6985)")),
  "user_rejected",
);
eq(
  "Safe{Wallet} rejection in cause",
  classifyTxError({ cause: { message: "Transaction was rejected" } }),
  "user_rejected",
);
eq(
  "revert reason that mentions a rejection",
  classifyTxError({
    shortMessage: 'The contract function "open" reverted with the following reason: Quote was rejected',
  }),
  "reverted",
);
// The two messages of SafeTransactionFailedError (utils/safeWallet.ts).
const safeFailure = (message: string) => Object.assign(new Error(message), { name: "SafeTransactionFailedError" });
eq(
  "Safe proposal rejected",
  classifyTxError(safeFailure("The transaction was rejected in your Safe.")),
  "user_rejected",
);
eq(
  "Safe executed, failed on-chain",
  classifyTxError(safeFailure("The transaction was executed by your Safe but failed on-chain.")),
  "reverted",
);
eq("anything else", classifyTxError(new Error("network down")), "other");
eq("not an error", classifyTxError(undefined), "other");

console.log("--- walletName ---");
eq("MetaMask", walletName("MetaMask"), "MetaMask");
eq("WalletConnect", walletName("WalletConnect"), "WalletConnect");
eq("two words", walletName("Coinbase Wallet"), "Coinbase Wallet");
eq("Rabby", walletName("Rabby Wallet"), "Rabby Wallet");
eq("Safe", walletName("Safe"), "Safe");
eq("trimmed", walletName("  Rainbow \n"), "Rainbow");
eq("address", walletName(WALLET), "other");
eq("short hex run", walletName("Wallet 0x616074f1"), "other");
eq("bare hex run", walletName("616074f143306b4c"), "other");
eq("not a plain name", walletName("me@example.com"), "other");
eq("too long", walletName("A".repeat(41)), "other");
eq("empty", walletName("   "), "other");
eq("missing", walletName(undefined), "other");
eq("not a string", walletName({ name: "MetaMask" }), "other");

console.log("--- consent ---");
const base = { consent: null, location: "US", gpc: false, dnt: false } as const;
eq("US, no choice: tracked", trackingAllowed(base), true);
eq("US, no choice: not asked", shouldAskConsent(base), false);
eq("DE, no choice: not tracked", trackingAllowed({ ...base, location: "DE" }), false);
eq("DE, no choice: asked", shouldAskConsent({ ...base, location: "DE" }), true);
eq("GB lower-case", shouldAskConsent({ ...base, location: "gb" }), true);
eq("EU outermost region (Réunion)", shouldAskConsent({ ...base, location: "RE" }), true);
eq("Switzerland", shouldAskConsent({ ...base, location: "CH" }), true);
eq("unknown country: not tracked", trackingAllowed({ ...base, location: null }), false);
eq("unknown country: not asked", shouldAskConsent({ ...base, location: null }), false);
eq("DE, accepted", trackingAllowed({ ...base, location: "DE", consent: "granted" }), true);
eq("US, declined", trackingAllowed({ ...base, consent: "denied" }), false);
eq("US with GPC: not tracked", trackingAllowed({ ...base, gpc: true }), false);
eq("DE with GPC: not asked", shouldAskConsent({ ...base, location: "DE", gpc: true }), false);
eq("GPC, accepted via Privacy choices", trackingAllowed({ ...base, gpc: true, consent: "granted" }), true);
eq("DNT, even accepted", trackingAllowed({ ...base, dnt: true, consent: "granted" }), false);

if (failures > 0) {
  console.error(`\n${failures} failure(s)`);
  process.exit(1);
}
console.log("\nall passed");
