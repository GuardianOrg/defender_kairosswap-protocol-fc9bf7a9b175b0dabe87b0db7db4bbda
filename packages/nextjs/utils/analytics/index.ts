import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { Mixpanel } from "mixpanel-browser/dist/mixpanel-core.cjs";
import {
  HANDOFF_TTL_MS,
  JOURNEY_LINES,
  classifyTxError,
  cleanMarket,
  enabledToken,
  scrubProps,
} from "~~/utils/analytics/pageContext";

export { cleanMarket, marketLabel, termValue, tokenValue, walletName } from "~~/utils/analytics/pageContext";
export type { Consent, ProductLine } from "~~/utils/analytics/pageContext";

/**
 * Mixpanel (tasks/plan-analytics.md). Any build with NEXT_PUBLIC_MIXPANEL_TOKEN sends events; set it
 * on the Amplify `main` branch only, or to 0 to switch analytics off. Without a token nothing is
 * sent, except that localhost prints events to the console so instrumentation can be checked with
 * `next dev`. IPFS builds never send: they have no server for the /api/kx relay.
 *
 * Mixpanel project tokens are public by design: the browser sends this one with every event.
 *
 * Everything exported here swallows its own errors: analytics must never break a transaction or a
 * render.
 */
const MIXPANEL_TOKEN = enabledToken(process.env.NEXT_PUBLIC_MIXPANEL_TOKEN);

const DEBUG_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

/** `send` when the build has a token, `debug` on localhost without one (console only), else `off`. */
export type AnalyticsMode = "send" | "debug" | "off";

export function getAnalyticsMode(): AnalyticsMode {
  if (typeof window === "undefined" || process.env.NEXT_PUBLIC_IPFS_BUILD === "true") return "off";
  if (MIXPANEL_TOKEN) return "send";
  return DEBUG_HOSTS.has(window.location.hostname) ? "debug" : "off";
}

/** The visitor's own choice, kept by us (not by Mixpanel) so we can decide before initialising it. */
export const CONSENT_KEY = "kx_analytics";

export function readConsent(): "granted" | "denied" | null {
  try {
    const value = localStorage.getItem(CONSENT_KEY);
    return value === "granted" || value === "denied" ? value : null;
  } catch {
    return null;
  }
}

export function writeConsent(value: "granted" | "denied"): void {
  try {
    localStorage.setItem(CONSENT_KEY, value);
  } catch {
    // Private mode: the choice holds for this page load only.
  }
}

/** Footer "Privacy choices" asks the consent banner to open with this event. */
export const PRIVACY_CHOICES_EVENT = "kx:privacy-choices";

let started = false;
let mode: AnalyticsMode = "off";

const listeners = new Set<() => void>();
const setStarted = (value: boolean) => {
  if (started === value) return;
  started = value;
  listeners.forEach(listener => listener());
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const getStarted = () => started;
const getServerStarted = () => false;

/**
 * True once this visit is being measured. Events that fire as soon as data loads (e.g. Market Viewed)
 * depend on it, so a visitor who accepts after the page has loaded still sends them.
 */
export function useAnalyticsStarted(): boolean {
  return useSyncExternalStore(subscribe, getStarted, getServerStarted);
}

// ---- Mixpanel SDK ----------------------------------------------------------------------------------
//
// The SDK is loaded only once a visit may be measured, so decliners, Do Not Track and builds without
// a token never download it. Events sent while it loads wait in `queued` and go out in order.

// Set once init() has run in this page load.
let sdk: Mixpanel | null = null;
let loading = false;
let queued: [string, Record<string, unknown>][] = [];

// Honoured by the 2.83 SDK but missing from its typings, so it can't sit in the typed init literal.
// With it on, the SDK copies raw utm_* values from the current URL into every event, past scrubProps;
// campaign tags reach Mixpanel only through our sanitised landing UTMs instead.
const UNTYPED_CONFIG = { track_marketing: false };

// Silences the `$opt_in` event the SDK would otherwise send when re-enabling tracking.
const NO_OPT_IN_EVENT = { track: () => undefined };

// IndexedDB databases the SDK opens on init even with feature flags and session recording off.
const SDK_DATABASES = ["mixpanelFlagsDb", "mixpanelBrowserDb"];

// Past the SDK's 2 s storage-lock timeout (see stopAnalytics).
const SDK_SETTLE_MS = 3_000;

const STORAGE_PROBE_KEY = "kx_probe";

const localStorageUsable = (): boolean => {
  try {
    localStorage.setItem(STORAGE_PROBE_KEY, "1");
    localStorage.removeItem(STORAGE_PROBE_KEY);
    return true;
  } catch {
    return false;
  }
};

/**
 * Start measuring this visit. Call only once the visitor may be measured: initialising Mixpanel
 * writes its device id to the browser even when it starts opted out.
 */
export function startAnalytics(): void {
  try {
    if (started) return;
    mode = getAnalyticsMode();
    if (mode === "off") return;
    // Without localStorage the SDK would keep its device id in a year-long cookie on the parent
    // domain instead, so such a visit is not measured at all.
    if (mode === "send") {
      if (!localStorageUsable()) return;
      loadMixpanel();
    }
    setStarted(true);
    restoreFlowState();
  } catch {
    // Not measured.
  }
}

function loadMixpanel(): void {
  if (sdk) {
    // Declined and then accepted in the same page load: init() would be ignored a second time, so opt
    // back in, under a new device id (opting out cleared storage, not the ids the SDK holds in memory).
    sdk.opt_in_tracking(NO_OPT_IN_EVENT);
    sdk.reset();
    return;
  }
  if (loading) return;
  loading = true;
  import("mixpanel-browser/dist/mixpanel-core.cjs")
    .then(({ default: mixpanel }) => {
      loading = false;
      // Declined while it loaded: never initialised, so nothing was stored.
      if (!started) return;
      initMixpanel(mixpanel);
      sdk = mixpanel;
      const pending = queued;
      queued = [];
      pending.forEach(([event, props]) => mixpanel.track(event, props));
    })
    .catch(() => {
      // Blocked or failed to load: this page load sends nothing.
      loading = false;
      queued = [];
    });
}

function initMixpanel(mixpanel: Mixpanel): void {
  // Only reached in `send` mode, which requires the token.
  mixpanel.init(MIXPANEL_TOKEN as string, {
    ...UNTYPED_CONFIG,
    // Same-origin proxy (app/api/kx/track/route.ts): fewer ad-block losses, and Mixpanel never sees
    // the page URL in a Referer header. No trailing slash, so Next doesn't 308 every batch, and so
    // EasyPrivacy's `/track/?verbose=` rule (aimed at Mixpanel proxies) doesn't block it.
    api_host: `${window.location.origin}/api/kx`,
    api_routes: { track: "track", engage: "engage", groups: "groups", flags: "flags" },
    persistence: "localStorage",
    // Behind the proxy Mixpanel would geolocate our server; country comes from our own lookup.
    ip: false,
    stop_utm_persistence: true,
    // No first-touch campaign tags and no initial-referrer URL are stored. The SDK still keeps the
    // referring search engine's name (sent) and its search query (blacklisted below, never sent).
    skip_first_touch_marketing: true,
    save_referrer: false,
    // Automatic click capture records link targets and labels, which on this site include wallet
    // addresses, tx hashes and referral ids. Every event is named and sent through track() instead.
    // Never turn on track_pageview either: it adds the raw query string.
    autocapture: false,
    track_pageview: false,
    property_blacklist: [
      "$current_url",
      "$pathname",
      "$referrer",
      "$initial_referrer",
      // The search query from a search-engine referrer.
      "mp_keyword",
      "gclid",
      "fbclid",
      "dclid",
      "msclkid",
      "ttclid",
      "twclid",
      "li_fat_id",
      "wbraid",
      "sccid",
      "ko_click_id",
    ],
  });
  // An opt-out flag left by an older build would drop every event. Our kx_analytics choice is the
  // source of truth, and we only get here when it allows tracking.
  if (mixpanel.has_opted_out_tracking()) mixpanel.opt_in_tracking(NO_OPT_IN_EVENT);
}

/**
 * Stop measuring and clear everything Mixpanel and the journey state stored in this browser, from this
 * visit or an earlier one. Idempotent and cheap when nothing is stored, so it is safe to call on every
 * page load that isn't measured. Our own kx_analytics choice is kept.
 */
export function stopAnalytics(): void {
  try {
    sdk?.opt_out_tracking();
  } catch {
    // The sweep below still clears its storage.
  }
  queued = [];
  context = {};
  flowState = { flow: null, handoff: null, page: null };
  clearStoredAnalytics();
  // The SDK's queue writes wait on a lock it polls in localStorage (giving up after 2 s), so an event
  // tracked just before can still land in its queue after the sweep. Sweep again once those have
  // settled, unless measuring has restarted by then.
  if (sdk) {
    setTimeout(() => {
      if (!started) clearStoredAnalytics();
    }, SDK_SETTLE_MS);
  }
  setStarted(false);
}

function clearStoredAnalytics(): void {
  try {
    sessionStorage.removeItem(FLOW_KEY);
  } catch {
    // Private mode: nothing was stored.
  }
  if (!MIXPANEL_TOKEN) return;
  // Every SDK key carries the token: mp_<token>_mixpanel, the __mpq_<token>_ev/_pp/_gr queues and
  // their locks, __mp_opt_in_out_<token>, and mp_tab_id_/mp_gen_new_tab_id_mixpanel_<token>.
  const token = MIXPANEL_TOKEN;
  for (const storage of ["localStorage", "sessionStorage"] as const) {
    try {
      const store = window[storage];
      const keys = Array.from({ length: store.length }, (_, i) => store.key(i));
      keys.forEach(key => {
        if (key && key !== CONSENT_KEY && key.includes(token)) store.removeItem(key);
      });
    } catch {
      // Blocked storage: nothing was stored.
    }
  }
  try {
    const idb = window.indexedDB;
    if (!idb) return;
    const remove = (names: string[]) => names.forEach(name => idb.deleteDatabase(name));
    // Where the browser can list databases, only existing ones are deleted. A database the loaded SDK
    // still holds open is deleted once that connection closes.
    if (typeof idb.databases === "function") {
      idb
        .databases()
        .then(existing => remove(SDK_DATABASES.filter(name => existing.some(db => db.name === name))))
        .catch(() => undefined);
    } else {
      remove(SDK_DATABASES);
    }
  } catch {
    // No IndexedDB: nothing was stored.
  }
}

// The page context set so far (never persisted to storage). It is merged into each event when it is
// sent, rather than registered with the SDK, so neither the SDK loading late nor reset() can lose it.
let context: Record<string, unknown> = {};

/** Properties attached to every later event in this page load. */
export function setAnalyticsContext(props: Record<string, string | boolean | undefined>): void {
  try {
    if (!started) return;
    const clean = scrubProps(props);
    context = { ...context, ...clean };
    if (mode === "debug") console.info("[analytics] context", clean);
  } catch {
    // Dropped.
  }
}

/**
 * Send one named event. A no-op until analytics has started, so call sites never need to check.
 *
 * Sending waits for a microtask and merges the page context then, so an event fired from any effect
 * of a commit (Market Viewed after a navigation, or right after Accept) carries the context that
 * commit set, whatever order the effects ran in. Event properties override the context.
 */
export function track(event: string, props: Record<string, string | number | boolean | undefined> = {}): void {
  try {
    if (!started) return;
    const clean = scrubProps(props);
    queueMicrotask(() => send(event, clean));
  } catch {
    // Dropped.
  }
}

function send(event: string, props: Record<string, unknown>): void {
  try {
    if (!started) return;
    if (mode === "debug") {
      console.info("[analytics]", event, props);
      return;
    }
    const withContext = { ...context, ...props };
    if (sdk) sdk.track(event, withContext);
    // Timed when it happened (the SDK's own `time` property, in seconds), not when the SDK arrives.
    else if (loading) queued.push([event, { ...withContext, time: Date.now() / 1000 }]);
  } catch {
    // Dropped.
  }
}

// ---- Journey (flow) state -------------------------------------------------------------------------
//
// `flow` is the product line a visitor's journey started from, carried across pages so a market page
// or /borrow opened from carry still reads `carry` (pageContext.nextFlow). It lives in memory and,
// once the visit is measured, in sessionStorage: per tab, kept across reloads, and copied into a tab
// opened from a link. Before consent nothing is written.

const FLOW_KEY = "kx_flow";

// `page` is the route template the flow was last set on, so a reload or a side switch on the same
// market page keeps its journey.
type FlowState = { flow: string | null; handoff: { line: string; at: number } | null; page: string | null };

let flowState: FlowState = { flow: null, handoff: null, page: null };

const persistFlow = () => {
  if (!started || mode !== "send") return;
  try {
    sessionStorage.setItem(FLOW_KEY, JSON.stringify(flowState));
  } catch {
    // Private mode: memory only.
  }
};

/**
 * Once measuring starts, restore the tab's journey (after a reload, or in a tab opened from a link)
 * without overwriting what this page load already knows, then save it.
 */
function restoreFlowState(): void {
  if (mode !== "send") return;
  try {
    const raw = sessionStorage.getItem(FLOW_KEY);
    if (raw) {
      // Stored values are re-checked: only known journey lines and a well-formed hand-off are kept.
      const stored = JSON.parse(raw) as Partial<Record<keyof FlowState, unknown>>;
      const flow = typeof stored.flow === "string" && JOURNEY_LINES.has(stored.flow) ? stored.flow : null;
      const h = stored.handoff as { line?: unknown; at?: unknown } | null | undefined;
      const handoff =
        h && typeof h.line === "string" && JOURNEY_LINES.has(h.line) && typeof h.at === "number"
          ? { line: h.line, at: h.at }
          : null;
      const page = typeof stored.page === "string" && stored.page.startsWith("/") ? stored.page : null;
      flowState = {
        flow: flowState.flow ?? flow,
        handoff: flowState.handoff ?? handoff,
        page: flowState.page ?? page,
      };
    }
  } catch {
    // Unreadable or blocked: start fresh.
  }
  persistFlow();
}

/** Remember that a click on a page of `line` is about to lead to another page. */
export function markHandoff(line: string): void {
  try {
    flowState = { ...flowState, handoff: { line, at: Date.now() } };
    persistFlow();
  } catch {
    // Dropped.
  }
}

/** The pending hand-off, if it is recent enough to belong to the page now loading; consumed once read. */
export function takeHandoff(): string | null {
  try {
    const { handoff } = flowState;
    flowState = { ...flowState, handoff: null };
    persistFlow();
    return handoff && Date.now() - handoff.at < HANDOFF_TTL_MS ? handoff.line : null;
  } catch {
    return null;
  }
}

export const currentFlow = (): string | null => flowState.flow;

/** The route template the current flow was set on (survives a reload in this tab). */
export const flowPage = (): string | null => flowState.page;

export function setFlow(flow: string, page: string): void {
  try {
    flowState = { ...flowState, flow, page };
    persistFlow();
  } catch {
    // Dropped.
  }
}

/**
 * Leave the current journey and drop any pending hand-off, e.g. on a nav menu pick, so a page outside
 * a product line (portfolio, content) then reads `none` rather than the journey left behind.
 */
export function resetFlow(): void {
  try {
    flowState = { flow: null, handoff: null, page: null };
    persistFlow();
  } catch {
    // Dropped.
  }
}

// ---- Markets ---------------------------------------------------------------------------------------

/**
 * `Market Viewed` for a marketLabel() once it has loaded, once per `scope` and market while the
 * component is mounted (and again after a Decline and Accept). `scope` is for a page that shows the
 * same market under another product line, e.g. the market page's Buy/Supply tab.
 */
export function useMarketViewed(market: string | undefined, scope = ""): void {
  const analyticsStarted = useAnalyticsStarted();
  const viewed = useRef(new Set<string>());
  useEffect(() => {
    try {
      if (!analyticsStarted) {
        viewed.current.clear();
        return;
      }
      const label = cleanMarket(market);
      const key = `${scope}|${label}`;
      if (!label || viewed.current.has(key)) return;
      viewed.current.add(key);
      track("Market Viewed", { market: label });
    } catch {
      // Dropped.
    }
  }, [analyticsStarted, market, scope]);
}

/**
 * A stable callback that sends `Market Selected` for a market picked by hand (a marketLabel()), skipping
 * a label still loading and a repeat of the last pick.
 */
export function useMarketPick(): (market: string | undefined) => void {
  const analyticsStarted = useAnalyticsStarted();
  const lastPicked = useRef<string | undefined>(undefined);
  // Like useMarketViewed: after a Decline and a new Accept, the same pick counts again.
  useEffect(() => {
    if (!analyticsStarted) lastPicked.current = undefined;
  }, [analyticsStarted]);
  return useCallback((market: string | undefined) => {
    try {
      const label = cleanMarket(market);
      if (!started || !label || label === lastPicked.current) return;
      lastPicked.current = label;
      track("Market Selected", { market: label });
    } catch {
      // Dropped.
    }
  }, []);
}

// ---- Order tickets ---------------------------------------------------------------------------------

/** How long a ticket's blocker must stand before it counts, so one that clears as the page loads doesn't. */
const BLOCKED_SETTLE_MS = 1_500;

/** `surface` is set where the event isn't an order ticket's, e.g. `predict_card`. */
export type TicketContext = { product: string; market?: string; side?: string; order_type?: string; surface?: string };

/**
 * `Ticket Blocked` when the book refuses orders whatever is typed, for `reason` (a fixed code:
 * `no_liquidity`, `awaiting_report`, `trading_closed`, `series_not_open`), and that has stood for
 * BLOCKED_SETTLE_MS; once per reason and side while the component is mounted (and again after a Decline
 * and Accept). Blockers the visitor's own inputs run into (size, rate, wallet balance) are not reported:
 * they record trying out orders, not demand the book failed. Pass undefined otherwise, and while what the
 * reason depends on loads.
 */
export function useTicketBlocked(
  reason: string | undefined,
  { product, market, side, order_type, surface }: TicketContext,
) {
  const analyticsStarted = useAnalyticsStarted();
  const sent = useRef(new Set<string>());
  useEffect(() => {
    try {
      if (!analyticsStarted) {
        sent.current.clear();
        return;
      }
      const key = `${reason}|${side}`;
      if (!reason || sent.current.has(key)) return;
      const timer = setTimeout(() => {
        sent.current.add(key);
        track("Ticket Blocked", { reason, product, market: cleanMarket(market), side, order_type, surface });
      }, BLOCKED_SETTLE_MS);
      return () => clearTimeout(timer);
    } catch {
      // Dropped.
    }
  }, [analyticsStarted, reason, product, market, side, order_type, surface]);
}

// ---- Transactions ----------------------------------------------------------------------------------

/**
 * What a write is, for the transaction events: `product` is where it is booked (fixed per call site,
 * e.g. `borrow_fixed` for the loan router, `predict` for the Predict window), `action` what it does,
 * `market` the marketLabel() it touches (an order book's title), `side` an order book trade's side
 * (`pay_fixed` or `receive_fixed`). The page, product line and flow come from the context.
 */
export type TxAnalytics = { product?: string; action: string; market?: string; side?: string };

/**
 * Actions that open or add to a position, and order book trades that offset one (a close or partial close
 * is still a fill). Approvals, delegation, settlement, swap exits and withdrawals are not.
 */
const TRADE_ACTIONS: ReadonlySet<string> = new Set([
  "open_swap",
  "open_loan",
  "lock_loan",
  "lock_rate",
  "lp_supply",
  "book_take",
  "book_place",
  "book_offset",
]);

export type TxStage = "Prompted" | "Submitted" | "Queued" | "Confirmed" | "Failed";

export type TxContext = { page?: string; product_line?: string; flow?: string };

/**
 * The page context when a write starts. A transaction can still be mining after the visitor moves
 * on, so its later events carry this instead of whatever page is open by then.
 */
export const contextSnapshot = (): TxContext => ({
  page: typeof context.page === "string" ? context.page : undefined,
  product_line: typeof context.product_line === "string" ? context.product_line : undefined,
  flow: typeof context.flow === "string" ? context.flow : undefined,
});

/** `Transaction <stage>` for one write. Failures carry a fixed reason, never the error text. */
export function trackTx(
  stage: TxStage,
  analytics: TxAnalytics | undefined,
  failure?: { error?: unknown; reverted?: boolean; reason?: string },
  startedOn?: TxContext,
): void {
  try {
    const action = analytics?.action ?? "other";
    track(`Transaction ${stage}`, {
      // Event properties override the page context, so this pins the starting page.
      ...startedOn,
      product: analytics?.product,
      action,
      is_trade: TRADE_ACTIONS.has(action),
      market: cleanMarket(analytics?.market),
      side: analytics?.side,
      ...(failure ? { reason: failure.reason ?? classifyTxError(failure.error, failure.reverted) } : {}),
    });
  } catch {
    // Dropped.
  }
}

/**
 * Data attributes that make an element count as a market click: one delegated listener
 * (components/analytics/Analytics.tsx) turns a click on it into `Market Clicked`.
 * `surface` names the list (e.g. `markets_table`), `position` is the 1-based slot as rendered.
 */
export const marketClickAttrs = (market: string, surface: string, position?: number) => ({
  "data-mkt": market,
  "data-mkt-surface": surface,
  ...(position !== undefined ? { "data-mkt-pos": String(position) } : {}),
});
