/**
 * Pure helpers behind the Mixpanel integration (utils/analytics/index.ts). No browser or React APIs,
 * so `pnpm test:analytics` can run them under tsx.
 *
 * Privacy contract (tasks/plan-analytics.md): no event may carry a wallet address, transaction hash,
 * amount, referral id or query string. Everything here exists to turn URLs and on-chain values into
 * coarse labels before they reach `track()`, and `scrubProps` is the last line of defence.
 */
import { termDaysOf } from "~~/utils/fixedRateLoan/termPreference";

export type ProductLine =
  | "home"
  | "markets"
  | "earn"
  | "predict"
  | "get_started"
  | "bet"
  | "borrow_fixed"
  | "fixed_rates"
  | "carry"
  | "orderbook"
  | "vaults"
  | "portfolio"
  | "leaderboard"
  | "content"
  | "internal"
  | "other";

/** A path segment that is (or starts like) an address, tx hash or market id. */
const HEX_SEGMENT = /^0x[0-9a-f]+$/i;

const safeDecode = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/**
 * The route template for a pathname, e.g. `/market/0xabc…` → `/market/[marketId]`. Dynamic segments
 * are replaced by their `useParams()` key; any remaining hex segment becomes `[id]` so a route we
 * forgot to pass params for still never leaks an address. Never includes the query string.
 */
export function pageTemplate(pathname: string, params: Record<string, string | string[] | undefined> = {}): string {
  const placeholderByValue = new Map<string, string>();
  for (const [key, value] of Object.entries(params)) {
    const values = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
    for (const v of values) {
      placeholderByValue.set(v, `[${key}]`);
      placeholderByValue.set(safeDecode(v), `[${key}]`);
    }
  }
  const path = pathname.split(/[?#]/)[0] || "/";
  const segments = path.split("/").map(raw => {
    if (raw === "") return raw;
    const decoded = safeDecode(raw);
    return placeholderByValue.get(raw) ?? placeholderByValue.get(decoded) ?? (HEX_SEGMENT.test(decoded) ? "[id]" : raw);
  });
  // A catch-all param repeats its placeholder once per segment; collapse the run.
  const collapsed = segments.filter((seg, i) => !(seg.startsWith("[") && seg === segments[i - 1]));
  const template = collapsed.join("/");
  return template.length > 1 && template.endsWith("/") ? template.slice(0, -1) : template || "/";
}

const PREFIX_LINES: [string, ProductLine][] = [
  ["/market/predictions", "predict"],
  ["/market/home", "internal"],
  ["/market/list", "internal"],
  ["/markets", "markets"],
  ["/market", "markets"],
  ["/earn", "earn"],
  ["/predict", "predict"],
  ["/get-started", "get_started"],
  ["/borrow", "borrow_fixed"],
  ["/fix-rate", "fixed_rates"],
  ["/carry", "carry"],
  // The order books' Up/Down cards are Predict, wherever they are served.
  ["/orderbook/predict", "predict"],
  ["/orderbook", "orderbook"],
  ["/vaults", "vaults"],
  ["/portfolio", "portfolio"],
  ["/leaderboard", "leaderboard"],
  ["/learn", "content"],
  ["/reference-rates", "content"],
  ["/blog", "content"],
  ["/careers", "content"],
  ["/contact", "content"],
  ["/privacy", "content"],
  ["/terms", "content"],
  ["/tools", "internal"],
  ["/blockexplorer", "internal"],
  ["/faucet", "internal"],
  ["/settings", "internal"],
  ["/nft", "internal"],
];

/**
 * Product line for a route template. `view` is the market page's `?view=` value: the Earn list links
 * to `/market/[id]?view=earn`, which is the LP flow, so it counts as `earn`.
 */
export function productLineFor(template: string, view?: string | null): ProductLine {
  if (template === "/") return "home";
  const match = PREFIX_LINES.find(([prefix]) => template === prefix || template.startsWith(`${prefix}/`));
  if (!match) return "other";
  if (match[1] === "markets" && template.startsWith("/market/") && view === "earn") return "earn";
  return match[1];
}

const SYMBOL_PATTERN = /^[A-Za-z0-9.]{1,12}$/;

/**
 * A swap term as an analytics value, e.g. `30d`. Shared by market labels and term filters, and rounded
 * like the `term` the /borrow deep links carry.
 */
export const termValue = (seconds: bigint | number | string): string => `${termDaysOf(Number(seconds))}d`;

/** A token as an analytics value: the lower-cased ticker, or `other` for anything that isn't one. */
export const tokenValue = (symbol: string | null | undefined): string =>
  symbol && SYMBOL_PATTERN.test(symbol) ? symbol.toLowerCase() : "other";

/**
 * Human label for one side of a market, e.g. `USDC 30d Fixed`. Built from data the page already holds
 * (token symbol, swapTerm in seconds, rateType 0 = BUY_FIXED / 1 = BUY_FLOATING), so it works on every
 * chain. A token symbol comes from the token contract, so anything that isn't a short plain ticker
 * becomes `Other` rather than being forwarded.
 */
export function marketLabel(
  tokenSymbol: string | null | undefined,
  swapTermSeconds: bigint | number | string | null | undefined,
  rateType: number | null | undefined,
): string {
  const symbol =
    tokenSymbol && SYMBOL_PATTERN.test(tokenSymbol) ? tokenSymbol.toUpperCase() : tokenSymbol ? "Other" : "?";
  const seconds = swapTermSeconds === null || swapTermSeconds === undefined ? NaN : Number(swapTermSeconds);
  const term = Number.isFinite(seconds) && seconds > 0 ? termValue(seconds) : "?";
  const side = rateType === 0 ? "Fixed" : rateType === 1 ? "Variable" : "?";
  return `${symbol} ${term} ${side}`;
}

/**
 * A marketLabel() as an event value, or undefined when it is missing or still loading: a label with a
 * `?` ("? 90d Fixed") would split one market into two in the reports.
 */
export const cleanMarket = (label?: string): string | undefined => (label && !label.includes("?") ? label : undefined);

/** Destination of a nav link: the route template for our own pages, the hostname for external ones. */
export function navItemFromHref(href: string, origin: string): string {
  try {
    const url = new URL(href, origin);
    return url.origin === origin ? pageTemplate(url.pathname) : url.hostname;
  } catch {
    return "unknown";
  }
}

const HEX_RUN = /0x[0-9a-f]{6,}/i;
const QUERY_STRING = /[?&][A-Za-z0-9_]+=/;

const WALLET_NAME = /^[A-Za-z0-9 .'_-]{1,40}$/;
// Eight hex digits in a row, with or without 0x: part of an address or hash, never of a wallet brand.
const LONG_HEX = /[0-9a-f]{8,}/i;

/**
 * The connected wallet's brand (the wagmi connector name, e.g. `MetaMask`, `Rabby Wallet`), or `other`.
 * Injected wallets announce their own name, so only a short plain name is forwarded.
 */
export function walletName(name: unknown): string {
  if (typeof name !== "string") return "other";
  const trimmed = name.trim();
  return WALLET_NAME.test(trimmed) && !LONG_HEX.test(trimmed) ? trimmed : "other";
}

/**
 * Last line of defence before an event leaves the browser: any string value that still looks like an
 * address, hash or query string is replaced. Values are flat (we never send nested objects).
 */
export function scrubProps(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined) continue;
    out[key] = typeof value === "string" && (HEX_RUN.test(value) || QUERY_STRING.test(value)) ? "[redacted]" : value;
  }
  return out;
}

/**
 * Product lines a journey can start from. `flow` is one of these: the line the visitor was using when
 * they reached the current page, so a market page or /borrow opened from carry still reads `carry`.
 */
export const JOURNEY_LINES: ReadonlySet<string> = new Set([
  "home",
  "markets",
  "earn",
  "predict",
  "get_started",
  "bet",
  "borrow_fixed",
  "fixed_rates",
  "carry",
  "orderbook",
]);

/** How long a click's hand-off waits for the page it leads to. Longer means the click led nowhere. */
export const HANDOFF_TTL_MS = 15_000;

export type FlowInputs = {
  /** `?src=` on the landing URL (set only on hand-off links such as carry → /borrow). */
  src: string | null;
  /** Product line of the page where a market or hand-off link was clicked, if recent. */
  handoff: string | null;
  /** Route template of the page being viewed (pageTemplate). */
  page: string;
  /** Product line of the page being viewed. */
  productLine: ProductLine;
  /** The flow so far in this tab, if any. */
  current: string | null;
};

// A single market's page (`/market/[marketId]`, or `[id]` when its params were missing).
const MARKET_PAGE = /^\/market\/\[[A-Za-z]+\]$/;

/**
 * The journey a page view belongs to. An explicit hand-off (`src`, then a recent click) wins; a
 * product page otherwise starts its own journey; any other page (portfolio, content) keeps the
 * journey the visitor was on. So does a market page: it is opened from a list (markets, earn, the
 * home rates board), so landing on one directly, or coming back to it, is not a markets journey.
 */
export function nextFlow({ src, handoff, page, productLine, current }: FlowInputs): string {
  if (src && JOURNEY_LINES.has(src)) return src;
  if (handoff && JOURNEY_LINES.has(handoff)) return handoff;
  if (JOURNEY_LINES.has(productLine) && !MARKET_PAGE.test(page)) return productLine;
  return current ?? "none";
}

type ErrorLike = { name?: unknown; code?: unknown; message?: unknown; shortMessage?: unknown; cause?: unknown };

// How wallets word a declined request: "User rejected the request." (viem), "User denied transaction
// signature." (MetaMask), "denied by the user" (Ledger), "Transaction was rejected" (Safe{Wallet}).
const WALLET_REJECTION = /user (rejected|denied|cancell?ed)|(rejected|denied) by (the )?user|was rejected/i;

/**
 * A fixed reason for a failed transaction. Never the error text, which can hold balances, addresses
 * or decoded arguments. A revert is matched before a rejection's wording, which a revert reason can
 * contain.
 */
export function classifyTxError(error: unknown, reverted = false): "reverted" | "user_rejected" | "other" {
  if (reverted) return "reverted";
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current && typeof current === "object"; depth++) {
    const e = current as ErrorLike;
    const text = `${typeof e.shortMessage === "string" ? e.shortMessage : ""} ${
      typeof e.message === "string" ? e.message : ""
    }`;
    if (e.name === "UserRejectedRequestError" || e.code === 4001) return "user_rejected";
    // utils/safeWallet.ts: a proposal rejected in the Safe, or executed by it and failed on-chain.
    if (e.name === "SafeTransactionFailedError") return /rejected/i.test(text) ? "user_rejected" : "reverted";
    if (/reverted/i.test(text)) return "reverted";
    if (WALLET_REJECTION.test(text)) return "user_rejected";
    current = e.cause;
  }
  return "other";
}

/**
 * The Mixpanel token to use, or undefined when analytics is switched off: unset, empty, or `0` (so the
 * env var can be set to 0 to disable analytics without deleting it).
 */
export function enabledToken(raw: string | undefined): string | undefined {
  const token = raw?.trim();
  return token && token !== "0" ? token : undefined;
}

/** UTM tags from a landing URL's query, lower-cased; any value that isn't a plain tag becomes `other`. */
export function landingUtms(search: string): Record<string, string> {
  const params = new URLSearchParams(search);
  const out: Record<string, string> = {};
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"]) {
    const value = params.get(key);
    if (value === null) continue;
    const lower = value.trim().toLowerCase();
    out[key] = /^[a-z0-9._-]{1,64}$/.test(lower) && !HEX_RUN.test(lower) ? lower : "other";
  }
  return out;
}

/**
 * Countries where analytics waits for the visitor's consent: the EEA (EU 27, its outermost regions and
 * Åland, Iceland, Liechtenstein, Norway), the UK and its Crown Dependencies, Gibraltar and Switzerland. ISO 3166-1 alpha-2, as
 * returned by /api/geolocation.
 */
export const CONSENT_REQUIRED_COUNTRIES: ReadonlySet<string> = new Set(
  (
    "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE " + // EU 27
    "IS LI NO " + // rest of the EEA
    "AX GF GP MQ RE YT MF " + // EU territory that has its own country code
    "GB GG JE IM GI CH"
  ).split(" "),
);

export type Consent = "granted" | "denied" | null;

export type ConsentInputs = {
  consent: Consent;
  /** Country from /api/geolocation; null when the lookup failed or hasn't answered. */
  location: string | null;
  /** navigator.globalPrivacyControl */
  gpc: boolean;
  /** Do Not Track. The Mixpanel SDK honours it regardless, so we never start it then. */
  dnt: boolean;
};

/** An unknown country is treated like one that requires consent, so it is never measured without asking. */
export const requiresConsent = (location: string | null): boolean =>
  location === null || CONSENT_REQUIRED_COUNTRIES.has(location.toUpperCase());

/** Whether this visit may be measured. Only call once the geolocation lookup has settled. */
export function trackingAllowed({ consent, location, gpc, dnt }: ConsentInputs): boolean {
  if (dnt || consent === "denied") return false;
  if (consent === "granted") return true;
  return !gpc && !requiresConsent(location);
}

/**
 * Whether to ask: no choice made yet, no browser opt-out signal, and a known country whose law requires
 * consent. An unknown country is not asked (no law requires the banner there) and not measured either.
 */
export function shouldAskConsent({ consent, location, gpc, dnt }: ConsentInputs): boolean {
  return consent === null && !gpc && !dnt && location !== null && requiresConsent(location);
}
